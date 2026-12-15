// Summarises every model's run file in a results folder as a Markdown table. Each run is scored
// again from its saved proposal with the current checks in cases.ts.
//   node scripts/lookup-bench/report.ts [bench-results/lookup]
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CASES, type Proposal } from "./cases.ts";

const dir = process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? "bench-results/lookup";
interface Row {
  model: string;
  case: string;
  pass: boolean;
  reason: string;
  seconds: number;
  cost: number;
  proposal: Proposal | null;
  cannot_find: string | null;
  calls: { name: string; args: string; ok: boolean }[];
}

function fetchedUrl(args: string): string | null {
  try {
    return String((JSON.parse(args) as { url?: unknown }).url ?? "");
  } catch {
    return null;
  }
}

function rescore(row: Row): Row {
  const benchCase = CASES.find((c) => c.id === row.case);
  if (!benchCase || (row.reason.startsWith("stopped:") && !row.proposal && !row.cannot_find)) return row;
  const fetchedOk = new Set(
    row.calls
      .filter((call) => call.name === "fetch_url" && call.ok)
      .flatMap((call) => fetchedUrl(call.args) ?? []),
  );
  const check = benchCase.check({ proposal: row.proposal, cannotFind: row.cannot_find, fetchedOk });
  return { ...row, ...check };
}

const rows: Row[] = readdirSync(dir)
  .filter((file) => file.endsWith(".jsonl"))
  .flatMap((file) =>
    readFileSync(join(dir, file), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => rescore(JSON.parse(line) as Row)),
  );
const models = [...new Set(rows.map((row) => row.model))];
const cell = (list: Row[]) => `${list.filter((row) => row.pass).length}/${list.length}`;
console.log(`| Model | ${CASES.map((c) => c.id).join(" | ")} | Total | Avg s | Avg $ |`);
console.log(`|---|${CASES.map(() => "---").join("|")}|---|---|---|`);
for (const model of models) {
  const mine = rows.filter((row) => row.model === model);
  const avg = (key: "seconds" | "cost") => mine.reduce((sum, row) => sum + row[key], 0) / mine.length;
  console.log(
    `| ${model} | ${CASES.map((c) => cell(mine.filter((row) => row.case === c.id))).join(" | ")} | ${cell(mine)} | ${avg("seconds").toFixed(1)} | ${avg("cost").toFixed(4)} |`,
  );
}
if (process.argv.includes("--failures")) {
  console.log("\nFailures:");
  for (const row of rows.filter((r) => !r.pass)) console.log(`- ${row.model} ${row.case}: ${row.reason}`);
}
