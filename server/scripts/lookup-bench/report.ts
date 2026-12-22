// Summarises every model's run file in a results folder as a Markdown table. Each run is scored
// again from its saved proposal with the current checks in cases.ts.
//   node scripts/lookup-bench/report.ts [bench-results/lookup]
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CASES, type Outcome, type Proposal } from "./cases.ts";

const dir = process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? "bench-results/lookup";
interface Row {
  model: string;
  case: string;
  pass: boolean;
  reason: string;
  seconds: number;
  cost: number;
  stop?: string | null;
  proposal: Proposal | null;
  writes?: number;
  fetched?: string[];
  reply?: string;
  proposals?: Outcome["proposals"];
  written?: Outcome["written"];
  used_web?: boolean;
  today?: string;
}

// Runs from before the production rewrite have no fetched list; they keep the score they had.
function rescore(row: Row): Row {
  const benchCase = CASES.find((c) => c.id === row.case);
  if (!benchCase || !row.fetched || row.reason.startsWith("stopped:")) return row;
  const check = benchCase.check({
    proposal: row.proposal,
    proposals: row.proposals ?? (row.proposal ? [row.proposal] : []),
    writes: row.writes ?? 0,
    written: row.written ?? [],
    usedWeb: row.used_web ?? row.fetched.length > 0,
    today: row.today ?? "",
    fetchedOk: new Set(row.fetched),
    reply: row.reply ?? "",
  });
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
