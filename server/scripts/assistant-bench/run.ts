// Benchmarks a hosted model as the Macros assistant: simulated user messages against the real diary
// tools on an in-memory database, scored by what ends up in the diary. Each turn runs through the
// same turn builder and limits as the route, with the app's text-only history between turns.
//
//   BENCH_API_KEY=... node scripts/assistant-bench/run.ts --model deepseek/deepseek-v4.1-flash-1017 \
//     --base-url https://openrouter.ai/api --repeats 2 [--cases eggs-toast,delete] [--out bench-results]
//
// The run stops once --max-cost dollars are spent, checked after every completion.
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { and, eq, gte, isNull } from "drizzle-orm";
import type { ModelEndpoint, TurnTrace } from "../../src/assistant/chat.ts";
import type { Choice } from "../../src/assistant/tools.ts";
import { type HistoryMessage, runAssistantTurn, type TurnWrite } from "../../src/assistant/turn.ts";
import { diaryEntries } from "../../src/db/schema.ts";
import { readDay } from "../../src/http/diary-read.ts";
import { toolServices } from "../../src/mcp/tools.ts";
import { CASES, type Context, type DiaryEntry, type Outcome } from "./cases.ts";
import { seedHistory, seedPantry, seedUser, TIME_ZONE } from "./pantry.ts";

process.env.TEST_DB = "pglite";
const { startTestDatabase } = await import("../../test/database.ts");

const { values } = parseArgs({
  options: {
    model: { type: "string" },
    fallback: { type: "string" },
    "base-url": { type: "string" },
    repeats: { type: "string", default: "2" },
    cases: { type: "string" },
    out: { type: "string", default: "bench-results" },
    "max-cost": { type: "string", default: "3" },
  },
});
if (!values.model) throw new Error("--model is required");
// The key goes only to a base URL named on the command line.
if (!values["base-url"]) throw new Error("--base-url is required");
const endpoint: ModelEndpoint = {
  baseUrl: values["base-url"].replace(/\/+$/, ""),
  model: values.model,
  fallbackModels: values.fallback?.split(","),
  apiKey: process.env.BENCH_API_KEY?.trim() || undefined,
};
const selected = values.cases ? CASES.filter((c) => values.cases?.split(",").includes(c.id)) : CASES;
const repeats = Number(values.repeats);
const maxCost = Number(values["max-cost"]);
let spent = 0;
const budget = new AbortController();

const localDate = (offsetDays = 0) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(
    new Date(Date.now() + offsetDays * 86_400_000),
  );
const dates = { today: localDate(), yesterday: localDate(-1) };

// The instant of a wall-clock time today in the bench's zone, so the prompt and the tools share it.
function todayAt(time: string): Date {
  const guess = new Date(`${dates.today}T${time}:00Z`);
  const shown = new Intl.DateTimeFormat("sv-SE", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(guess);
  const offset = new Date(`${shown.replace(" ", "T")}Z`).getTime() - guess.getTime();
  return new Date(guess.getTime() - offset);
}

const database = await startTestDatabase("pglite");
const db = database.db;
const ids = await seedPantry(db);

mkdirSync(values.out, { recursive: true });
const slug = values.model.replaceAll(/[^a-z0-9.-]+/gi, "_");
const runFile = `${values.out}/${slug}.jsonl`;

// Today and yesterday, plus any other date the model wrote to during the conversation.
async function diaryState(
  context: Context,
  since: Date,
): Promise<{ entries: DiaryEntry[]; remainingKcal: number | null }> {
  const read = toolServices(db, context.user).read;
  const written = await db
    .selectDistinct({ date: diaryEntries.localDate })
    .from(diaryEntries)
    .where(
      and(
        eq(diaryEntries.userId, context.user.scope.userId),
        isNull(diaryEntries.deletedAt),
        gte(diaryEntries.recordedAt, since),
      ),
    );
  const entries: DiaryEntry[] = [];
  let remainingKcal: number | null = null;
  for (const date of new Set([dates.today, dates.yesterday, ...written.map((row) => row.date)])) {
    const day = await readDay(read, { date });
    if (!day.ok) throw new Error(`readDay failed: ${day.error.code}`);
    if (date === dates.today) remainingKcal = day.value.remaining?.energy_kcal?.remaining ?? null;
    for (const section of Object.values(day.value.meals)) {
      for (const entry of section.entries) {
        entries.push({
          date,
          meal: entry.meal,
          foodId: entry.food_id,
          label: entry.food_label,
          amount: entry.conversion?.amount ?? null,
          kcal: entry.nutrients.energy_kcal ?? null,
          protein: entry.nutrients.protein_g ?? null,
        });
      }
    }
  }
  return { entries, remainingKcal };
}

const operationsOf = (writes: TurnWrite[]) =>
  writes.flatMap((write) => {
    const id = (write.output as { operation_id?: unknown }).operation_id;
    return typeof id === "string" ? [{ operation_id: id, undone: false }] : [];
  });

console.log(`[Assistant bench] ${values.model}: ${selected.length} cases x ${repeats}`);
runs: for (let repeat = 1; repeat <= repeats; repeat++) {
  for (const benchCase of selected) {
    if (spent >= maxCost) {
      console.log(`[Assistant bench] Stopped: spent $${spent.toFixed(4)} of the $${maxCost} limit`);
      break runs;
    }
    const user = await seedUser(db);
    const context: Context = { db, user, ids, dates };
    await seedHistory(db, user, ids, (n) => localDate(-n));
    await benchCase.setup?.(context);

    const now = todayAt(benchCase.time);
    const history: HistoryMessage[] = [];
    const traces: TurnTrace[] = [];
    let wrote = false;
    let reply = "";
    let choices: Choice[] = [];
    let caseCost = 0;
    const since = new Date(Math.min(Date.now(), now.getTime()));
    const started = performance.now();
    for (const turn of benchCase.turns) {
      const result = await runAssistantTurn({
        db,
        endpoint,
        caller: user,
        turnId: randomUUID(),
        history,
        message: turn,
        now,
        signal: budget.signal,
        onCompletion: (usage) => {
          caseCost += usage.cost;
          spent += usage.cost;
          if (spent >= maxCost) budget.abort();
        },
      });
      traces.push(result.trace);
      wrote ||= result.writes.length > 0;
      reply = result.reply;
      choices = result.choices;
      history.push(
        { role: "user", content: turn },
        { role: "assistant", content: result.reply, operations: operationsOf(result.writes) },
      );
      if (result.trace.stop && result.trace.stop !== "step_limit") break;
    }
    const seconds = (performance.now() - started) / 1000;
    const calls = traces.flatMap((trace) => trace.toolCalls);
    const stopped = traces.find((trace) => trace.stop && trace.stop !== "step_limit");
    const state = await diaryState(context, since);
    const outcome: Outcome = { ...state, reply, wrote, choices };
    const check = stopped
      ? {
          pass: false,
          reason: `stopped: ${stopped.stop}${stopped.upstreamError ? ` (${stopped.upstreamError})` : ""}`,
        }
      : benchCase.check(outcome, context);
    const record = {
      model: values.model,
      case: benchCase.id,
      skill: benchCase.skill,
      repeat,
      pass: check.pass,
      reason: check.reason,
      seconds: Math.round(seconds * 10) / 10,
      steps: traces.reduce((sum, trace) => sum + trace.steps, 0),
      tool_calls: calls.length,
      failed_calls: calls.filter((call) => !call.ok).length,
      step_limit: traces.some((trace) => trace.stop === "step_limit"),
      prompt_tokens: traces.reduce((sum, trace) => sum + trace.promptTokens, 0),
      completion_tokens: traces.reduce((sum, trace) => sum + trace.completionTokens, 0),
      cost: caseCost,
      models_used: [...new Set(traces.flatMap((trace) => trace.modelsUsed))],
      reply,
      choices: choices.map((choice) => choice.label),
      calls: calls.map(({ output: _output, ...call }) => call),
      entries: state.entries.map(({ date, meal, label, amount, kcal }) => ({
        date,
        meal,
        label,
        amount,
        kcal,
      })),
    };
    appendFileSync(runFile, `${JSON.stringify(record)}\n`);
    console.log(
      `${check.pass ? "PASS" : "FAIL"} ${benchCase.id} #${repeat} ${record.seconds}s ${record.tool_calls} calls (${record.failed_calls} failed) $${caseCost.toFixed(4)}${check.pass ? "" : ` - ${check.reason}`}`,
    );
  }
}
console.log(`[Assistant bench] Spent $${spent.toFixed(4)}`);
await database.close();
