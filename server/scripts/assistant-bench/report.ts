// Summarises the benchmark runs in a results folder as a Markdown report.
//   node scripts/assistant-bench/report.ts bench-results > bench-results/report.md
import { readdirSync, readFileSync } from "node:fs";

interface Run {
  model: string;
  case: string;
  skill: string;
  pass: boolean;
  reason: string;
  seconds: number;
  tool_calls: number;
  failed_calls: number;
  step_limit: boolean;
  completion_tokens: number;
  cost?: number;
  reply: string;
  calls: { name: string; ok: boolean }[];
}

const WRITE_TOOLS = new Set([
  "log_foods",
  "quick_add",
  "log_saved_meal",
  "update_entry",
  "delete_entries",
  "undo",
]);

// A failed run that wrote nothing and ended on a question: in the app the user would answer it.
const asked = (run: Run) =>
  !run.pass && run.reply.includes("?") && !run.calls.some((call) => call.ok && WRITE_TOOLS.has(call.name));

const folder = process.argv[2] ?? "bench-results";
const runs: Run[] = readdirSync(folder)
  .filter((name) => name.endsWith(".jsonl"))
  .flatMap((name) =>
    readFileSync(`${folder}/${name}`, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Run),
  );

const models = [...new Set(runs.map((run) => run.model))];
const cases = [...new Map(runs.map((run) => [run.case, run.skill])).entries()];
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};
const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "-");

const lines: string[] = ["# Macros assistant benchmark", ""];
lines.push(
  "| Model | Passed | Asked a question instead | Wrong result | Median time | Tool calls per run | Failed tool calls | Hit step limit | Median output tokens | Cost per run |",
);
lines.push("|---|---|---|---|---|---|---|---|---|---|");
for (const model of models) {
  const mine = runs.filter((run) => run.model === model);
  const passed = mine.filter((run) => run.pass).length;
  const questions = mine.filter(asked).length;
  const wrong = mine.length - passed - questions;
  const calls = mine.reduce((sum, run) => sum + run.tool_calls, 0);
  const failed = mine.reduce((sum, run) => sum + run.failed_calls, 0);
  const cost = mine.reduce((sum, run) => sum + (run.cost ?? 0), 0);
  const costCell = cost ? `$${(cost / mine.length).toFixed(4)}` : "local";
  lines.push(
    `| ${model} | ${passed} of ${mine.length} (${pct(passed, mine.length)}) | ${questions} | ${wrong} (${pct(wrong, mine.length)}) | ${median(mine.map((run) => run.seconds)).toFixed(0)} s | ${(calls / mine.length).toFixed(1)} | ${pct(failed, calls)} | ${mine.filter((run) => run.step_limit).length} | ${median(mine.map((run) => run.completion_tokens)).toFixed(0)} | ${costCell} |`,
  );
}

lines.push("", "## By case", "");
lines.push(`| Case | Skill | ${models.join(" | ")} |`);
lines.push(`|---|---|${models.map(() => "---").join("|")}|`);
for (const [id, skill] of cases) {
  const cells = models.map((model) => {
    const mine = runs.filter((run) => run.model === model && run.case === id);
    return `${mine.filter((run) => run.pass).length}/${mine.length}`;
  });
  lines.push(`| ${id} | ${skill} | ${cells.join(" | ")} |`);
}

lines.push("", "## Failures", "");
for (const model of models) {
  const failures = runs.filter((run) => run.model === model && !run.pass);
  if (failures.length === 0) continue;
  lines.push(`### ${model}`, "");
  for (const run of failures)
    lines.push(`- ${run.case}: ${asked(run) ? "asked a question: " : ""}${run.reason}`);
  lines.push("");
}

console.log(lines.join("\n"));
