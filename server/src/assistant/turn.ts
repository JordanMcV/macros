import { z } from "zod";
import type { Db } from "../db/client.ts";
import type { McpCaller } from "../mcp/tools.ts";
import {
  type ChatMessage,
  type CompletionUsage,
  type ModelEndpoint,
  runTurn,
  type TurnTrace,
} from "./chat.ts";
import { type LabelReading, labelReading } from "./label.ts";
import type { LookupBudget, Proposal } from "./lookup.ts";
import { systemPrompt } from "./prompt.ts";
import { ASSISTANT_WRITE_TOOLS, assistantTools, type Choice } from "./tools.ts";
import type { WebDeps } from "./web.ts";

// One limit set for the route and the benchmark. The app gives up after 90 s, so the turn's deadline
// leaves it time to receive what was committed.
export const ASSISTANT_LIMITS = {
  turns: 20,
  windowMs: 60_000,
  history: 20,
  historyOperations: 10,
  deadlineMs: 55_000,
  // A lookup takes about 7 steps: search, fetch two pages, propose, reply, plus a diary search.
  maxSteps: 10,
  callsPerStep: 6,
  calls: 16,
  writes: 6,
  contextChars: 200_000,
  attempts: 4,
  retryAfterMaxMs: 10_000,
};

export const historyMessage = z.discriminatedUnion("role", [
  z.strictObject({
    role: z.literal("user"),
    content: z.string().max(4000),
    // What was read from the photo sent with this message.
    label: labelReading.optional(),
  }),
  z.strictObject({
    role: z.literal("assistant"),
    content: z.string().max(4000),
    operations: z
      .array(z.strictObject({ operation_id: z.string().max(100), undone: z.boolean() }))
      .max(ASSISTANT_LIMITS.historyOperations)
      .optional(),
  }),
]);
export type HistoryMessage = z.infer<typeof historyMessage>;

export interface TurnWrite {
  tool: string;
  output: unknown;
}

export interface TurnResult {
  reply: string;
  writes: TurnWrite[];
  choices: Choice[];
  proposals: Proposal[];
  // Whether the turn searched or fetched; its whole cost then counts against the daily allowance.
  usedWeb: boolean;
  trace: TurnTrace;
}

export const INCOMPLETE_SAVED = "I could not finish that. The changes shown were saved.";
export const INCOMPLETE_NOTHING = "I could not finish that. Nothing was changed.";

export function localClock(timeZone: string, now: Date) {
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-GB", { timeZone, ...options }).format(now);
  return {
    date: new Intl.DateTimeFormat("en-CA", { timeZone }).format(now),
    weekday: part({ weekday: "long" }),
    time: part({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    timeZone,
  };
}

// The app keeps the conversation as text. Its write cards come back as operation ids, so "undo that"
// can name the operation; tool calls and results never come back, so no client can forge one.
const withLabel = (content: string, label: LabelReading | undefined) =>
  label ? `${content}\n\nNutrition label read from the user's photo: ${JSON.stringify(label)}` : content;

export function historyMessages(history: readonly HistoryMessage[]): ChatMessage[] {
  return history.map((message) => {
    if (message.role === "user") return { role: "user", content: withLabel(message.content, message.label) };
    if (!message.operations?.length) {
      return { role: message.role, content: message.content };
    }
    const ids = message.operations.map((op) => `${op.operation_id}${op.undone ? " (undone)" : ""}`);
    return {
      role: "assistant",
      content: `${message.content}\n\nOperations in this reply: ${ids.join(", ")}`,
    };
  });
}

// The model sometimes copies the operations line of the history into its reply.
const withoutOperations = (reply: string) =>
  reply.replace(/\s*Operations in this reply:[\s\S]*$/, "") || "Done.";

// The successful writes, once per operation: a replayed write returns the same operation.
export function writesOf(trace: TurnTrace): TurnWrite[] {
  const seen = new Set<string>();
  return trace.toolCalls.flatMap((call) => {
    if (!call.ok || !ASSISTANT_WRITE_TOOLS.has(call.name)) return [];
    const id = (call.output as { operation_id?: unknown } | undefined)?.operation_id;
    if (typeof id === "string") {
      if (seen.has(id)) return [];
      seen.add(id);
    }
    return [{ tool: call.name, output: call.output }];
  });
}

export interface TurnRequest {
  db: Db;
  endpoint: ModelEndpoint;
  caller: Pick<McpCaller, "scope" | "timeZone">;
  turnId: string;
  history: readonly HistoryMessage[];
  message: string;
  // The label on the photo sent with this message.
  label?: LabelReading;
  // The one clock of the turn: the prompt and every tool read it.
  now: Date;
  signal?: AbortSignal;
  beforeWrite?: () => Promise<boolean>;
  onCompletion?: (usage: CompletionUsage) => void;
  // The web lookup tools. Without them the assistant only works with the diary.
  web?: { deps: WebDeps; budget: LookupBudget };
}

// One user turn, as the route runs it. The deadline starts here.
export async function runAssistantTurn(request: TurnRequest): Promise<TurnResult> {
  const deadline = AbortSignal.timeout(ASSISTANT_LIMITS.deadlineMs);
  const signal = request.signal ? AbortSignal.any([deadline, request.signal]) : deadline;
  // Without a new photo, the newest label of the conversation can still be used: "make it 3 slices".
  const label =
    request.label ??
    request.history
      .flatMap((message) => (message.role === "user" && message.label ? [message.label] : []))
      .at(-1);
  const tools = assistantTools(
    request.db,
    request.caller,
    { id: request.turnId, now: request.now },
    request.web ? { ...request.web, signal } : undefined,
    label,
  );
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: systemPrompt(localClock(request.caller.timeZone, request.now), {
        web: Boolean(request.web),
        label: label !== undefined,
      }),
    },
    ...historyMessages(request.history),
    { role: "user", content: withLabel(request.message, request.label) },
  ];
  const trace = await runTurn(request.endpoint, messages, tools, {
    limits: ASSISTANT_LIMITS,
    signal,
    beforeWrite: request.beforeWrite,
    onCompletion: (usage) => {
      tools.lookup?.addCost(usage.cost);
      request.onCompletion?.(usage);
    },
  });
  const writes = writesOf(trace);
  // A proposal is stored and stays confirmable even when the turn stops early.
  const proposals = tools.proposals();
  const usedWeb = tools.lookup?.state.usedWeb ?? false;
  if (trace.stop !== null) {
    const saved = writes.length > 0 || proposals.length > 0;
    return {
      reply: saved ? INCOMPLETE_SAVED : INCOMPLETE_NOTHING,
      writes,
      choices: [],
      proposals,
      usedWeb,
      trace,
    };
  }
  return {
    reply: withoutOperations(trace.reply),
    writes,
    choices: await tools.choices(),
    proposals,
    usedWeb,
    trace,
  };
}
