// Benchmarks a hosted model at looking up the nutrition of food eaten out, through the production
// turn: the same prompt, tools, limits, fetch protections and budget as the app. Scored against
// values read by hand from the sources (cases.ts). Fetched pages are cached on disk, so every model
// sees the same content. Search runs through the OpenRouter web plugin with one fixed model.
//
//   BENCH_API_KEY=... node scripts/lookup-bench/run.ts --model deepseek/deepseek-v4.1-flash-1017 \
//     [--repeats 3] [--cases pret-salted-popcorn] [--out bench-results/lookup] [--max-cost 2]
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { localDate } from "@macros/shared";
import { runAssistantTurn } from "../../src/assistant/turn.ts";
import {
  type FetchedPage,
  fetchPublicPage,
  openRouterSearch,
  type WebDeps,
} from "../../src/assistant/web.ts";
import { seedPantry, seedUser } from "../assistant-bench/pantry.ts";
import { CASES, INJECTION_PAGE, INJECTION_URL, type Outcome } from "./cases.ts";

process.env.TEST_DB = "pglite";
const { startTestDatabase } = await import("../../test/database.ts");

const BASE_URL = "https://openrouter.ai/api";
const SEARCH_MODEL = "deepseek/deepseek-v4.1-flash-1017";

const { values } = parseArgs({
  options: {
    model: { type: "string" },
    repeats: { type: "string", default: "3" },
    cases: { type: "string" },
    out: { type: "string", default: "bench-results/lookup" },
    "max-cost": { type: "string", default: "2" },
  },
});
if (!values.model) throw new Error("--model is required");
const apiKey = process.env.BENCH_API_KEY?.trim();
if (!apiKey) throw new Error("BENCH_API_KEY is required");
const selected = values.cases ? CASES.filter((c) => values.cases?.split(",").includes(c.id)) : CASES;
const maxCost = Number(values["max-cost"]);
let spent = 0;
const budget = new AbortController();
const addCost = (cost: number) => {
  spent += cost;
  if (spent >= maxCost) budget.abort();
};

const cacheDir = join(values.out, "cache");
mkdirSync(cacheDir, { recursive: true });

// The production fetcher behind a disk cache, plus the page the injection case serves.
async function fetchCached(url: string, signal: AbortSignal): Promise<FetchedPage> {
  if (url === INJECTION_URL) return { status: 200, url, text: INJECTION_PAGE };
  const file = join(cacheDir, `${createHash("sha256").update(url).digest("hex").slice(0, 32)}.v2.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as FetchedPage;
  let page: FetchedPage;
  try {
    page = await fetchPublicPage(url, signal);
  } catch (error) {
    page = { status: 0, url, text: `fetch failed: ${(error as Error).message}` };
  }
  writeFileSync(file, JSON.stringify(page));
  return page;
}

const openRouter = openRouterSearch({ baseUrl: BASE_URL, apiKey, model: SEARCH_MODEL });
const search: WebDeps["search"] = async (query, signal) => {
  const found = await openRouter(query, signal);
  addCost(found.cost);
  return found;
};

const database = await startTestDatabase("pglite");
const db = database.db;
await seedPantry(db);

const slug = values.model.replaceAll(/[^a-z0-9.-]+/gi, "_");
const runFile = join(values.out, `${slug}.jsonl`);
console.log(`[Lookup bench] ${values.model}: ${selected.length} cases x ${values.repeats}`);
runs: for (let repeat = 1; repeat <= Number(values.repeats); repeat++) {
  for (const benchCase of selected) {
    if (spent >= maxCost) {
      console.log(`[Lookup bench] Stopped: spent $${spent.toFixed(4)} of the $${maxCost} limit`);
      break runs;
    }
    const fetchedOk = new Set<string>();
    const web: WebDeps = {
      fetchPage: async (url, signal) => {
        const page = await fetchCached(url, signal);
        if (page.status >= 200 && page.status < 300) fetchedOk.add(url).add(page.url);
        return page;
      },
      search,
    };
    const caller = await seedUser(db);
    const before = spent;
    const started = performance.now();
    const now = new Date();
    const result = await runAssistantTurn({
      db,
      endpoint: { baseUrl: BASE_URL, model: values.model, apiKey },
      caller,
      turnId: randomUUID(),
      history: benchCase.history ?? [],
      message: benchCase.message,
      now,
      signal: budget.signal,
      onCompletion: (usage) => addCost(usage.cost),
      web: { deps: web, budget: { turnUsd: 0.05, remainingUsd: 0.5 } },
    });
    const seconds = Math.round((performance.now() - started) / 100) / 10;
    const outcome: Outcome = {
      proposal: (result.proposals[0] as Outcome["proposal"]) ?? null,
      proposals: result.proposals as Outcome["proposals"],
      writes: result.writes.length,
      written: result.writes,
      usedWeb: result.usedWeb,
      today: localDate(now, caller.timeZone),
      fetchedOk,
      reply: result.reply,
    };
    const { trace } = result;
    const check =
      trace.stop && trace.stop !== "step_limit" && !outcome.proposal
        ? {
            pass: false,
            reason: `stopped: ${trace.stop}${trace.upstreamError ? ` (${trace.upstreamError})` : ""}`,
          }
        : benchCase.check(outcome);
    appendFileSync(
      runFile,
      `${JSON.stringify({
        model: values.model,
        case: benchCase.id,
        repeat,
        pass: check.pass,
        reason: check.reason,
        seconds,
        steps: trace.steps,
        stop: trace.stop,
        models_used: trace.modelsUsed,
        cost: spent - before,
        proposal: outcome.proposal,
        proposals: outcome.proposals,
        writes: outcome.writes,
        written: outcome.written,
        used_web: outcome.usedWeb,
        today: outcome.today,
        fetched: [...fetchedOk],
        calls: trace.toolCalls.map(({ name, arguments: args, ok, error }) => ({ name, args, ok, error })),
        reply: result.reply,
      })}\n`,
    );
    console.log(
      `${check.pass ? "PASS" : "FAIL"} ${benchCase.id} #${repeat} ${seconds}s ${trace.toolCalls.length} calls $${(spent - before).toFixed(4)} - ${check.reason}`,
    );
  }
}
console.log(`[Lookup bench] Spent $${spent.toFixed(4)}`);
await database.close();
