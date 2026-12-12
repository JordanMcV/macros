import { Hono } from "hono";
import { z } from "zod";
import { type ChatMessage, type LocalModel, runTurn } from "../assistant/chat.ts";
import { systemPrompt } from "../assistant/prompt.ts";
import { ASSISTANT_WRITE_TOOLS, assistantTools } from "../assistant/tools.ts";
import type { Auth } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { FixedWindowCounter } from "../http/rate.ts";
import { requireUser, type SessionEnv } from "../http/session.ts";
import { describeError, log } from "../log.ts";
import { webScope } from "../repository/index.ts";
import { invalidRequest } from "./responses.ts";

interface Deps {
  db: Db;
  auth: Auth;
  config: Config;
}

export const ASSISTANT_LIMITS = { turns: 20, windowMs: 60_000, history: 20, maxSteps: 8, timeoutMs: 60_000 };

// The app keeps the conversation and sends its text with each turn. Tool calls and results stay on
// the server, so a client cannot hand the model a forged tool result.
const turnBody = z.strictObject({
  history: z
    .array(z.strictObject({ role: z.enum(["user", "assistant"]), content: z.string().max(4000) }))
    .max(ASSISTANT_LIMITS.history)
    .default([]),
  message: z.string().trim().min(1).max(2000),
});

function localClock(timeZone: string, now: Date) {
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-GB", { timeZone, ...options }).format(now);
  return {
    date: new Intl.DateTimeFormat("en-CA", { timeZone }).format(now),
    weekday: part({ weekday: "long" }),
    time: part({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    timeZone,
  };
}

export function assistantRoutes(deps: Deps) {
  const app = new Hono<SessionEnv>();
  const counter = new FixedWindowCounter();
  const { config } = deps;

  app.use("/api/assistant/*", requireUser(deps));

  app.post("/api/assistant/turns", async (c) => {
    if (!config.OPENROUTER_API_KEY) return c.json({ error: "assistant_disabled" }, 503);
    const user = c.get("user");
    const hit = counter.hit(`user:${user.id}`, ASSISTANT_LIMITS.turns, ASSISTANT_LIMITS.windowMs);
    if (!hit.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(hit.retryAfter) });

    const body: unknown = await c.req.json().catch(() => undefined);
    const parsed = turnBody.safeParse(body);
    if (!parsed.success) return invalidRequest(c, parsed.error);

    const model: LocalModel = {
      baseUrl: config.ASSISTANT_BASE_URL,
      model: config.ASSISTANT_MODEL,
      fallbackModels: config.ASSISTANT_FALLBACK_MODELS,
      apiKey: config.OPENROUTER_API_KEY,
      maxSteps: ASSISTANT_LIMITS.maxSteps,
      timeoutMs: ASSISTANT_LIMITS.timeoutMs,
    };
    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt(localClock(user.timeZone, new Date())) },
      ...parsed.data.history,
      { role: "user", content: parsed.data.message },
    ];
    const tools = assistantTools(deps.db, { scope: webScope(user), timeZone: user.timeZone });
    const logContext = { model: config.ASSISTANT_MODEL, history: parsed.data.history.length };

    const started = performance.now();
    let trace: Awaited<ReturnType<typeof runTurn>>;
    try {
      trace = await runTurn(model, messages, tools);
    } catch (error) {
      log.error("[Assistant] Turn failed", { ...logContext, ...describeError(error) });
      return c.json({ error: "assistant_unavailable" }, 502);
    }
    const writes = trace.toolCalls
      .filter((call) => call.ok && ASSISTANT_WRITE_TOOLS.has(call.name))
      .map((call) => ({ tool: call.name, output: call.output }));
    log.info("[Assistant] Turn answered", {
      ...logContext,
      models_used: trace.modelsUsed,
      steps: trace.steps,
      tool_calls: trace.toolCalls.length,
      failed_calls: trace.toolCalls.filter((call) => !call.ok).length,
      writes: writes.length,
      prompt_tokens: trace.promptTokens,
      completion_tokens: trace.completionTokens,
      cost: trace.cost,
      stopped_at_step_limit: trace.stoppedAtStepLimit,
      duration_ms: Math.round(performance.now() - started),
    });
    return c.json({
      reply: trace.reply,
      writes,
      model: trace.modelsUsed.at(-1) ?? null,
      stopped_at_step_limit: trace.stoppedAtStepLimit,
    });
  });

  return app;
}
