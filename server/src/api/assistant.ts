import { mcpSchemas } from "@macros/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { ModelEndpoint } from "../assistant/chat.ts";
import { confirmBody, confirmProposal } from "../assistant/proposals.ts";
import { ASSISTANT_LIMITS, historyMessage, runAssistantTurn, type TurnResult } from "../assistant/turn.ts";
import { cachedFetcher, fetchPublicPage, openRouterSearch, type WebDeps } from "../assistant/web.ts";
import type { Auth } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { FixedWindowCounter } from "../http/rate.ts";
import { requireUser, type SessionEnv, stillSignedIn } from "../http/session.ts";
import { describeError, log } from "../log.ts";
import { webScope } from "../repository/index.ts";
import { invalidRequest } from "./responses.ts";

interface Deps {
  db: Db;
  auth: Auth;
  config: Config;
}

export { ASSISTANT_LIMITS };

// A finished turn is answered again from here, without the model, when the app retries it.
export const TURN_CACHE = { ttlMs: 15 * 60_000, maxEntries: 500 };

const turnBody = z.strictObject({
  turn_id: z.uuid(),
  history: z.array(historyMessage).max(ASSISTANT_LIMITS.history).default([]),
  message: z.string().trim().min(1).max(2000),
});

interface TurnResponse {
  reply: string;
  writes: TurnResult["writes"];
  choices: TurnResult["choices"];
  proposals: TurnResult["proposals"];
  model: string | null;
  stopped_at_step_limit: boolean;
  incomplete: boolean;
}

export function assistantRoutes(deps: Deps) {
  const app = new Hono<SessionEnv>();
  const counter = new FixedWindowCounter();
  const running = new Set<string>();
  const finished = new Map<string, { at: number; response: TurnResponse }>();
  const { config } = deps;
  // Lookup spend per user for the current UTC day. It resets with the process, which errs towards
  // allowing a lookup, never towards a runaway: each turn is capped on its own too.
  const lookupSpend = new Map<string, { day: string; usd: number }>();
  const today = () => new Date().toISOString().slice(0, 10);
  const spentToday = (userId: string) => {
    const entry = lookupSpend.get(userId);
    return entry && entry.day === today() ? entry.usd : 0;
  };
  const web: WebDeps | null =
    config.ASSISTANT_WEB === "on" && config.OPENROUTER_API_KEY
      ? {
          fetchPage: cachedFetcher(fetchPublicPage),
          search: openRouterSearch({
            baseUrl: config.ASSISTANT_BASE_URL,
            apiKey: config.OPENROUTER_API_KEY,
            model: config.ASSISTANT_MODEL,
          }),
        }
      : null;

  const remembered = (key: string, now: number) => {
    const hit = finished.get(key);
    if (hit && now - hit.at > TURN_CACHE.ttlMs) finished.delete(key);
    return hit && now - hit.at <= TURN_CACHE.ttlMs ? hit.response : undefined;
  };
  const remember = (key: string, response: TurnResponse, now: number) => {
    for (const [old, entry] of finished) {
      if (finished.size < TURN_CACHE.maxEntries && now - entry.at <= TURN_CACHE.ttlMs) break;
      finished.delete(old);
    }
    finished.set(key, { at: now, response });
  };

  app.use("/api/assistant/*", requireUser(deps));

  app.post("/api/assistant/turns", async (c) => {
    if (!config.OPENROUTER_API_KEY) return c.json({ error: "assistant_disabled" }, 503);
    const user = c.get("user");
    const hit = counter.hit(`user:${user.id}`, ASSISTANT_LIMITS.turns, ASSISTANT_LIMITS.windowMs);
    if (!hit.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(hit.retryAfter) });

    const body: unknown = await c.req.json().catch(() => undefined);
    const parsed = turnBody.safeParse(body);
    if (!parsed.success) return invalidRequest(c, parsed.error);

    const key = `${user.id}:${parsed.data.turn_id}`;
    const stored = remembered(key, Date.now());
    if (stored) return c.json(stored);
    if (running.has(key)) return c.json({ error: "turn_in_progress" }, 409);

    const endpoint: ModelEndpoint = {
      baseUrl: config.ASSISTANT_BASE_URL,
      model: config.ASSISTANT_MODEL,
      fallbackModels: config.ASSISTANT_FALLBACK_MODELS,
      apiKey: config.OPENROUTER_API_KEY,
    };
    const logContext = { model: config.ASSISTANT_MODEL, history: parsed.data.history.length };
    const headers = c.req.raw.headers;
    const started = performance.now();
    running.add(key);
    let result: TurnResult;
    try {
      result = await runAssistantTurn({
        db: deps.db,
        endpoint,
        caller: { scope: webScope(user), timeZone: user.timeZone },
        turnId: parsed.data.turn_id,
        history: parsed.data.history,
        message: parsed.data.message,
        now: new Date(),
        signal: c.req.raw.signal,
        beforeWrite: () => stillSignedIn(deps, headers, user),
        ...(web
          ? {
              web: {
                deps: web,
                budget: {
                  turnUsd: config.ASSISTANT_LOOKUP_TURN_USD,
                  remainingUsd: config.ASSISTANT_LOOKUP_DAILY_USD - spentToday(user.id),
                },
              },
            }
          : {}),
      });
    } catch (error) {
      log.error("[Assistant] Turn failed", { ...logContext, ...describeError(error) });
      return c.json({ error: "assistant_unavailable" }, 502);
    } finally {
      running.delete(key);
    }

    const { trace, writes } = result;
    if (result.usedWeb) lookupSpend.set(user.id, { day: today(), usd: spentToday(user.id) + trace.cost });
    const fields = {
      ...logContext,
      models_used: trace.modelsUsed,
      final_model: trace.finalModel,
      steps: trace.steps,
      tool_calls: trace.toolCalls.length,
      failed_calls: trace.toolCalls.filter((call) => !call.ok).length,
      writes: writes.length,
      choices: result.choices.length,
      proposals: result.proposals.length,
      used_web: result.usedWeb,
      prompt_tokens: trace.promptTokens,
      completion_tokens: trace.completionTokens,
      cost: trace.cost,
      stop: trace.stop,
      upstream_error: trace.upstreamError,
      duration_ms: Math.round(performance.now() - started),
    };
    const saved = writes.length > 0 || result.proposals.length > 0;
    if (trace.stop === "revoked" && !saved) {
      log.warn("[Assistant] Turn stopped: signed out", fields);
      return c.json({ error: "unauthenticated" }, 401);
    }
    if ((trace.stop === "upstream" || trace.stop === "aborted") && !saved) {
      log.error("[Assistant] Turn failed", fields);
      return c.json({ error: "assistant_unavailable" }, 502);
    }
    (trace.stop ? log.warn : log.info)(
      trace.stop ? "[Assistant] Turn stopped early" : "[Assistant] Turn answered",
      fields,
    );
    const response: TurnResponse = {
      reply: result.reply,
      writes,
      choices: result.choices,
      proposals: result.proposals,
      model: trace.finalModel,
      stopped_at_step_limit: trace.stop === "step_limit",
      incomplete: trace.stop !== null,
    };
    // An incomplete turn runs again on retry; its writes replay through the ledger.
    if (!response.incomplete) remember(key, response, Date.now());
    return c.json(response);
  });

  // Saves a looked-up food as its card showed it and logs one serving. Safe to repeat.
  app.post("/api/assistant/proposals/:id/confirm", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!mcpSchemas.id.safeParse(id).success) return c.json({ error: "not_found" }, 404);
    const body: unknown = await c.req.json().catch(() => undefined);
    const parsed = confirmBody.safeParse(body ?? {});
    if (!parsed.success) return invalidRequest(c, parsed.error);
    const result = await confirmProposal(
      deps.db,
      { scope: webScope(user), timeZone: user.timeZone },
      id,
      parsed.data,
    );
    if (!result.ok) {
      if (result.error.code === "not_found") return c.json({ error: "not_found" }, 404);
      log.error("[Assistant] Proposal confirm failed", { proposal_id: id, error: result.error.error });
      return c.json({ error: "confirm_failed" }, 422);
    }
    log.info("[Assistant] Proposal confirmed", { proposal_id: id, tool: result.value.write.tool });
    return c.json(result.value);
  });

  return app;
}
