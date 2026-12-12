// Benchmarks a local model as the Macros assistant: simulated user messages against the real diary
// tools on an in-memory database, scored by what ends up in the diary.
//
//   node scripts/assistant-bench/run.ts --model qwen/qwen3.5-9b --base-url http://mac-mini:1234 \
//     --repeats 2 [--cases eggs-toast,delete] [--out bench-results]
//
// For a hosted model, set BENCH_API_KEY and pass --base-url https://openrouter.ai/api. The run stops
// starting new cases once --max-cost dollars are spent. Pass --temperature default to send none.
import { appendFileSync, mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { and, eq, gte, isNull } from "drizzle-orm";
import { type ChatMessage, runTurn, type TurnTrace } from "../../src/assistant/chat.ts";
import { systemPrompt } from "../../src/assistant/prompt.ts";
import { assistantTools } from "../../src/assistant/tools.ts";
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
    "base-url": { type: "string", default: "http://mac-mini:1234" },
    repeats: { type: "string", default: "2" },
    cases: { type: "string" },
    out: { type: "string", default: "bench-results" },
    temperature: { type: "string", default: "0.2" },
    "max-cost": { type: "string", default: "3" },
  },
});
if (!values.model) throw new Error("--model is required");
const model = {
  baseUrl: values["base-url"],
  model: values.model,
  fallbackModels: values.fallback?.split(","),
  apiKey: process.env.BENCH_API_KEY?.trim() || undefined,
  temperature: values.temperature === "default" ? undefined : Number(values.temperature),
  maxSteps: 12,
  timeoutMs: 600_000,
};
const selected = values.cases ? CASES.filter((c) => values.cases?.split(",").includes(c.id)) : CASES;
const repeats = Number(values.repeats);
const maxCost = Number(values["max-cost"]);
let spent = 0;

const WRITE_TOOLS = new Set([
  "log_foods",
  "quick_add",
  "log_saved_meal",
  "update_entry",
  "delete_entries",
  "undo",
]);

const localDate = (offsetDays = 0) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(
    new Date(Date.now() + offsetDays * 86_400_000),
  );
const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, weekday: "long" }).format(new Date());
const dates = { today: localDate(), yesterday: localDate(-1) };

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
    if (!day.ok) throw new Error(`readDay failed: ${JSON.stringify(day.error)}`);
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

    const tools = assistantTools(db, user);
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: systemPrompt({ date: dates.today, weekday, time: benchCase.time, timeZone: TIME_ZONE }),
      },
    ];
    const traces: TurnTrace[] = [];
    const since = new Date();
    const started = performance.now();
    let error: string | undefined;
    try {
      for (const turn of benchCase.turns) {
        messages.push({ role: "user", content: turn });
        traces.push(await runTurn(model, messages, tools));
      }
    } catch (caught) {
      error = String(caught);
    }
    const seconds = (performance.now() - started) / 1000;
    const calls = traces.flatMap((trace) => trace.toolCalls);
    const cost = traces.reduce((sum, trace) => sum + trace.cost, 0);
    spent += cost;
    const state = await diaryState(context, since);
    const outcome: Outcome = {
      ...state,
      reply: traces.at(-1)?.reply ?? "",
      wrote: calls.some((call) => call.ok && WRITE_TOOLS.has(call.name)),
    };
    const check = error ? { pass: false, reason: `error: ${error}` } : benchCase.check(outcome, context);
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
      step_limit: traces.some((trace) => trace.stoppedAtStepLimit),
      prompt_tokens: traces.reduce((sum, trace) => sum + trace.promptTokens, 0),
      completion_tokens: traces.reduce((sum, trace) => sum + trace.completionTokens, 0),
      cost,
      models_used: [...new Set(traces.flatMap((trace) => trace.modelsUsed))],
      reply: outcome.reply,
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
      `${check.pass ? "PASS" : "FAIL"} ${benchCase.id} #${repeat} ${record.seconds}s ${record.tool_calls} calls (${record.failed_calls} failed) $${cost.toFixed(4)}${check.pass ? "" : ` - ${check.reason}`}`,
    );
  }
}
console.log(`[Assistant bench] Spent $${spent.toFixed(4)}`);
await database.close();
