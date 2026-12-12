import type { OpenAiTool, ToolOutcome } from "./tools.ts";

// A model served over the OpenAI-compatible chat API, for example LM Studio on the Mac mini.
export interface LocalModel {
  baseUrl: string;
  model: string;
  // OpenRouter tries these in order when the primary model fails or is unavailable.
  fallbackModels?: string[];
  apiKey?: string;
  temperature?: number;
  maxSteps?: number;
  timeoutMs?: number;
}

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolTrace {
  name: string;
  arguments: string;
  ok: boolean;
  error?: string;
  output?: unknown;
}

export interface TurnTrace {
  reply: string;
  steps: number;
  toolCalls: ToolTrace[];
  promptTokens: number;
  completionTokens: number;
  modelMs: number;
  cost: number;
  modelsUsed: string[];
  stoppedAtStepLimit: boolean;
}

interface Completion {
  model?: string;
  choices: { message: { content: string | null; reasoning_content?: string; tool_calls?: ToolCall[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
}

// Reasoning some models leave in the content: Qwen's think tags, Gemma's thought channel.
const THINK = /<think>[\s\S]*?<\/think>|<\|channel>[\s\S]*?<channel\|>/g;

async function complete(
  model: LocalModel,
  messages: ChatMessage[],
  tools: OpenAiTool[],
): Promise<Completion> {
  for (let attempt = 1; ; attempt++) {
    const response = await request(model, messages, tools);
    if (response.status === 429 && attempt < 6) {
      await new Promise((resolve) => setTimeout(resolve, attempt * 15_000));
      continue;
    }
    if (!response.ok) throw new Error(`Model server answered ${response.status}: ${await response.text()}`);
    return (await response.json()) as Completion;
  }
}

function request(model: LocalModel, messages: ChatMessage[], tools: OpenAiTool[]): Promise<Response> {
  return fetch(`${model.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(model.apiKey ? { authorization: `Bearer ${model.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: model.model,
      ...(model.fallbackModels?.length ? { models: [model.model, ...model.fallbackModels] } : {}),
      messages,
      tools,
      tool_choice: "auto",
      ...(model.temperature === undefined ? {} : { temperature: model.temperature }),
      stream: false,
      // OpenRouter reports the cost of each request when asked.
      ...(model.apiKey ? { usage: { include: true } } : {}),
    }),
    signal: AbortSignal.timeout(model.timeoutMs ?? 300_000),
  });
}

// Runs one user turn: the model calls tools until it answers in text or hits the step limit.
// The messages array is extended in place, so a later turn continues the conversation.
export async function runTurn(
  model: LocalModel,
  messages: ChatMessage[],
  tools: { definitions: OpenAiTool[]; call(name: string, args: string): Promise<ToolOutcome> },
): Promise<TurnTrace> {
  const trace: TurnTrace = {
    reply: "",
    steps: 0,
    toolCalls: [],
    promptTokens: 0,
    completionTokens: 0,
    modelMs: 0,
    cost: 0,
    modelsUsed: [],
    stoppedAtStepLimit: false,
  };
  const maxSteps = model.maxSteps ?? 10;
  while (trace.steps < maxSteps) {
    trace.steps += 1;
    const started = performance.now();
    const completion = await complete(model, messages, tools.definitions);
    trace.modelMs += performance.now() - started;
    trace.promptTokens += completion.usage?.prompt_tokens ?? 0;
    trace.completionTokens += completion.usage?.completion_tokens ?? 0;
    trace.cost += completion.usage?.cost ?? 0;
    if (completion.model && !trace.modelsUsed.includes(completion.model))
      trace.modelsUsed.push(completion.model);
    const message = completion.choices[0]?.message;
    const content = (message?.content ?? "").replace(THINK, "").trim();
    const calls = message?.tool_calls ?? [];
    messages.push({
      role: "assistant",
      content: content || null,
      ...(calls.length ? { tool_calls: calls } : {}),
    });
    if (calls.length === 0) {
      trace.reply = content;
      return trace;
    }
    for (const call of calls) {
      let outcome: ToolOutcome;
      try {
        outcome = await tools.call(call.function.name, call.function.arguments);
      } catch (error) {
        outcome = { ok: false, content: JSON.stringify({ error: "internal_error" }) };
        trace.toolCalls.push({
          name: call.function.name,
          arguments: call.function.arguments,
          ok: false,
          error: String(error),
        });
        messages.push({ role: "tool", tool_call_id: call.id, content: outcome.content });
        continue;
      }
      trace.toolCalls.push({
        name: call.function.name,
        arguments: call.function.arguments,
        ok: outcome.ok,
        ...(outcome.ok ? { output: outcome.output } : { error: outcome.content }),
      });
      messages.push({ role: "tool", tool_call_id: call.id, content: outcome.content });
    }
  }
  trace.stoppedAtStepLimit = true;
  return trace;
}
