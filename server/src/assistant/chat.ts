import { z } from "zod";
import type { OpenAiTool, ToolOutcome } from "./tools.ts";

// A model served over the OpenAI-compatible chat API: OpenRouter in production and the benchmark.
export interface ModelEndpoint {
  baseUrl: string;
  model: string;
  // OpenRouter tries these in order when the primary model fails or is unavailable.
  fallbackModels?: string[];
  apiKey?: string;
}

// The bounds of one turn. The route and the benchmark share ASSISTANT_LIMITS (turn.ts).
export interface TurnLimits {
  maxSteps: number;
  callsPerStep: number;
  calls: number;
  writes: number;
  // The serialised conversation sent to the model, in characters.
  contextChars: number;
  attempts: number;
  retryAfterMaxMs: number;
}

const toolCall = z.object({
  id: z.string().min(1).max(200),
  type: z.literal("function").optional(),
  function: z.object({ name: z.string().max(100), arguments: z.string().default("") }),
});
type ToolCall = z.infer<typeof toolCall>;

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

// OpenRouter can answer 200 with an error in the body, or with an error finish reason.
const completionSchema = z.object({
  model: z.string().optional(),
  error: z.unknown().optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({
          content: z.string().nullish(),
          tool_calls: z.array(toolCall).nullish(),
        }),
      }),
    )
    .optional(),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
      cost: z.number().optional(),
    })
    .nullish(),
});
type Completion = z.infer<typeof completionSchema>;

export interface ToolTrace {
  name: string;
  arguments: string;
  ok: boolean;
  error?: string;
  output?: unknown;
}

export interface CompletionUsage {
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  cost: number;
}

// Why a turn ended before the model answered in text.
export type TurnStop = "aborted" | "upstream" | "revoked" | "limit" | "step_limit";

export interface TurnTrace {
  reply: string;
  steps: number;
  toolCalls: ToolTrace[];
  promptTokens: number;
  completionTokens: number;
  modelMs: number;
  cost: number;
  modelsUsed: string[];
  // The model that wrote the final completion.
  finalModel: string | null;
  stop: TurnStop | null;
  // The class of the upstream failure, never its body.
  upstreamError?: string;
}

export interface TurnTools {
  definitions: OpenAiTool[];
  isWrite(name: string): boolean;
  call(name: string, args: string): Promise<ToolOutcome>;
}

export interface TurnOptions {
  limits: TurnLimits;
  // The turn's deadline combined with the client's request; aborting stops the turn.
  signal: AbortSignal;
  // Before each write, after the model has had time to think: false stops the turn.
  beforeWrite?: () => Promise<boolean>;
  onCompletion?: (usage: CompletionUsage) => void;
}

export class UpstreamError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`Model server failed: ${code}`);
    this.code = code;
  }
}

// Reasoning some models leave in the content: Qwen's think tags, Gemma's thought channel.
const THINK = /<think>[\s\S]*?<\/think>|<\|channel>[\s\S]*?<channel\|>/g;

const RETRY_BASE_MS = 1_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function retryAfterMs(response: Response): number | undefined {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

// One completion, retried on 429, 5xx, and error envelopes while the turn's signal allows.
async function complete(
  endpoint: ModelEndpoint,
  messages: ChatMessage[],
  tools: OpenAiTool[],
  options: TurnOptions,
): Promise<Completion> {
  const { limits, signal } = options;
  for (let attempt = 1; ; attempt++) {
    let failure: string;
    let waitMs = RETRY_BASE_MS * attempt;
    let response: Response;
    try {
      response = await request(endpoint, messages, tools, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      failure = "network_error";
      if (attempt >= limits.attempts) throw new UpstreamError(failure);
      await sleep(waitMs, signal);
      continue;
    }
    if (response.ok) {
      const parsed = completionSchema.safeParse(await response.json().catch(() => undefined));
      const choice = parsed.data?.choices?.[0];
      if (!parsed.success) failure = "invalid_completion";
      else if (parsed.data.error !== undefined) failure = "error_envelope";
      else if (!choice) failure = "no_choices";
      else if (choice.finish_reason === "error") failure = "error_finish";
      else return parsed.data;
    } else {
      await response.body?.cancel();
      failure = `status_${response.status}`;
      if (response.status !== 429 && response.status < 500) throw new UpstreamError(failure);
      if (response.status === 429)
        waitMs = Math.min(retryAfterMs(response) ?? waitMs, limits.retryAfterMaxMs);
    }
    if (attempt >= limits.attempts) throw new UpstreamError(failure);
    await sleep(waitMs, signal);
  }
}

function request(
  endpoint: ModelEndpoint,
  messages: ChatMessage[],
  tools: OpenAiTool[],
  signal: AbortSignal,
): Promise<Response> {
  return fetch(`${endpoint.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: endpoint.model,
      ...(endpoint.fallbackModels?.length ? { models: [endpoint.model, ...endpoint.fallbackModels] } : {}),
      messages,
      tools,
      tool_choice: "auto",
      stream: false,
      // OpenRouter reports the cost of each request when asked.
      ...(endpoint.apiKey ? { usage: { include: true } } : {}),
    }),
    signal,
  });
}

const refusal = (error: string, message: string) => JSON.stringify({ error, message });

// Runs one user turn: the model calls tools until it answers in text, or the turn stops early. The
// messages array is extended in place. Upstream failures and aborts end the turn with `stop` set,
// so the writes already committed are still in the trace.
export async function runTurn(
  endpoint: ModelEndpoint,
  messages: ChatMessage[],
  tools: TurnTools,
  options: TurnOptions,
): Promise<TurnTrace> {
  const { limits, signal } = options;
  const trace: TurnTrace = {
    reply: "",
    steps: 0,
    toolCalls: [],
    promptTokens: 0,
    completionTokens: 0,
    modelMs: 0,
    cost: 0,
    modelsUsed: [],
    finalModel: null,
    stop: null,
  };
  const seenIds = new Set<string>();
  let writes = 0;
  const reject = (call: ToolCall, error: string, message: string) => {
    trace.toolCalls.push({ name: call.function.name, arguments: call.function.arguments, ok: false, error });
    messages.push({ role: "tool", tool_call_id: call.id, content: refusal(error, message) });
  };

  while (trace.steps < limits.maxSteps) {
    if (signal.aborted) {
      trace.stop = "aborted";
      return trace;
    }
    if (JSON.stringify(messages).length > limits.contextChars) {
      trace.stop = "limit";
      return trace;
    }
    trace.steps += 1;
    const started = performance.now();
    let completion: Completion;
    try {
      completion = await complete(endpoint, messages, tools.definitions, options);
    } catch (error) {
      trace.modelMs += performance.now() - started;
      if (signal.aborted) {
        trace.stop = "aborted";
      } else {
        trace.stop = "upstream";
        trace.upstreamError = error instanceof UpstreamError ? error.code : "network_error";
      }
      return trace;
    }
    trace.modelMs += performance.now() - started;
    const usage: CompletionUsage = {
      model: completion.model ?? null,
      promptTokens: completion.usage?.prompt_tokens ?? 0,
      completionTokens: completion.usage?.completion_tokens ?? 0,
      cost: completion.usage?.cost ?? 0,
    };
    trace.promptTokens += usage.promptTokens;
    trace.completionTokens += usage.completionTokens;
    trace.cost += usage.cost;
    if (usage.model) {
      trace.finalModel = usage.model;
      if (!trace.modelsUsed.includes(usage.model)) trace.modelsUsed.push(usage.model);
    }
    options.onCompletion?.(usage);

    const message = completion.choices?.[0]?.message;
    const content = (message?.content ?? "").replace(THINK, "").trim();
    // A repeated call id cannot be answered twice; the model never sees the repeat.
    const calls: ToolCall[] = [];
    for (const call of message?.tool_calls ?? []) {
      if (seenIds.has(call.id)) {
        trace.toolCalls.push({
          name: call.function.name,
          arguments: call.function.arguments,
          ok: false,
          error: "duplicate_call_id",
        });
        continue;
      }
      seenIds.add(call.id);
      calls.push({ ...call, type: "function" });
    }
    const dropped = (message?.tool_calls?.length ?? 0) > 0 && calls.length === 0;
    // Only repeated calls and no text: ask again, as if this completion never came.
    if (dropped && !content) continue;
    messages.push({
      role: "assistant",
      content: content || null,
      ...(calls.length ? { tool_calls: calls } : {}),
    });
    if (calls.length === 0) {
      trace.reply = content;
      return trace;
    }

    for (const [index, call] of calls.entries()) {
      if (signal.aborted) {
        trace.stop = "aborted";
        return trace;
      }
      if (index >= limits.callsPerStep) {
        reject(call, "too_many_calls", `At most ${limits.callsPerStep} tool calls per reply.`);
        continue;
      }
      if (trace.toolCalls.filter((done) => done.error !== "duplicate_call_id").length >= limits.calls) {
        reject(call, "turn_call_limit", "This turn has used all its tool calls. Answer the user now.");
        continue;
      }
      const write = tools.isWrite(call.function.name);
      if (write && writes >= limits.writes) {
        reject(call, "turn_write_limit", "This turn has made all the changes it may. Answer the user now.");
        continue;
      }
      if (write && options.beforeWrite && !(await options.beforeWrite())) {
        trace.stop = "revoked";
        return trace;
      }
      let outcome: ToolOutcome;
      try {
        outcome = await tools.call(call.function.name, call.function.arguments);
      } catch (error) {
        trace.toolCalls.push({
          name: call.function.name,
          arguments: call.function.arguments,
          ok: false,
          error: error instanceof Error ? error.name : "internal_error",
        });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({ error: "internal_error" }),
        });
        continue;
      }
      if (write && outcome.ok) writes += 1;
      trace.toolCalls.push({
        name: call.function.name,
        arguments: call.function.arguments,
        ok: outcome.ok,
        ...(outcome.ok ? { output: outcome.output } : { error: outcome.content }),
      });
      messages.push({ role: "tool", tool_call_id: call.id, content: outcome.content });
    }
  }
  trace.stop = "step_limit";
  return trace;
}
