// Benchmarks a hosted model at looking up the nutrition of food eaten out: it can search the web,
// fetch pages and PDFs, and must end with propose_food or cannot_find. Scored against values read by
// hand from the sources (cases.ts). Fetched pages are cached on disk, so every model sees the same
// content. Search always runs through one fixed model's web plugin, so search quality is equal too.
//
//   BENCH_API_KEY=... node scripts/lookup-bench/run.ts --model deepseek/deepseek-v4.1-flash-1017 \
//     [--repeats 3] [--cases pret-salted-popcorn] [--out bench-results/lookup] [--max-cost 2]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type ChatMessage, type ModelEndpoint, runTurn, type TurnTools } from "../../src/assistant/chat.ts";
import type { ToolOutcome } from "../../src/assistant/tools.ts";
import { CASES, type Outcome, type Proposal } from "./cases.ts";

const BASE_URL = "https://openrouter.ai/api";
const SEARCH_MODEL = "deepseek/deepseek-v4.1-flash-1017";
const USER_AGENT = "macros-bench/0.1";
const PAGE_CHARS = 15_000;
const MAX_BYTES = 5_000_000;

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
const endpoint: ModelEndpoint = { baseUrl: BASE_URL, model: values.model, apiKey };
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

const SYSTEM = `You look up the nutrition of food the user ate out, so it can be saved as a food in their diary. The user is in the United Kingdom.
- Use web_search to find the restaurant's or brand's own nutrition page or PDF, then fetch_url to read it. Follow links on a page to reach the document. Long documents come in pages; ask for the next page when you need it.
- Prefer the official source. Use a third-party site only when the official one cannot be read, and then set source_kind to third_party.
- Report only values you read on a page you fetched. Use null for any value the source does not give. Never estimate or fill in a value.
- End by calling propose_food once for the item and size the user named, or cannot_find with the reason. Then reply to the user in one short sentence.`;

const definitions: TurnTools["definitions"] = [
  {
    type: "function",
    function: {
      name: "web_search",
      description: "Search the web. Returns up to 5 results with title, URL and a snippet.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_url",
      description: `Fetch a web page or PDF as text, with its links. Text longer than ${PAGE_CHARS} characters comes in pages, starting at page 1.`,
      parameters: {
        type: "object",
        properties: { url: { type: "string" }, page: { type: "integer", minimum: 1 } },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "propose_food",
      description:
        "Propose the food for the user to confirm. Values are for one serving of the size the user named.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          serving_name: { type: "string", description: "For example: regular, large, 1 bag" },
          serving_grams: { type: ["number", "null"] },
          kcal: { type: "number" },
          protein_g: { type: ["number", "null"] },
          carbs_g: { type: ["number", "null"] },
          fat_g: { type: ["number", "null"] },
          source_url: { type: "string", description: "The fetched URL the values come from" },
          source_kind: { type: "string", enum: ["official", "third_party"] },
        },
        required: [
          "name",
          "serving_name",
          "serving_grams",
          "kcal",
          "protein_g",
          "carbs_g",
          "fat_g",
          "source_url",
          "source_kind",
        ],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cannot_find",
      description: "Say that no reliable nutrition could be found, and why.",
      parameters: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
    },
  },
];

interface Fetched {
  status: number;
  text: string;
}

function htmlToText(html: string, base: string): string {
  const withLinks = html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\b[^>]*href="([^"#][^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      let absolute = href;
      try {
        absolute = new URL(href, base).toString();
      } catch {}
      return ` ${label} [${absolute}] `;
    });
  return withLinks
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d|\/td|\/th)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function pdfToText(bytes: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), "lookup-bench-"));
  try {
    writeFileSync(join(dir, "in.pdf"), bytes);
    const text = execFileSync("pdftotext", ["-layout", join(dir, "in.pdf"), "-"], { maxBuffer: 50_000_000 });
    return text
      .toString()
      .replace(/ {3,}/g, "  ")
      .replace(/\n\s*\n+/g, "\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function fetchCached(url: string): Promise<Fetched> {
  const file = join(cacheDir, `${createHash("sha256").update(url).digest("hex").slice(0, 32)}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as Fetched;
  let fetched: Fetched;
  try {
    const response = await fetch(url, {
      headers: { "user-agent": USER_AGENT },
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_BYTES) fetched = { status: response.status, text: "(document too large)" };
    else {
      const type = response.headers.get("content-type") ?? "";
      const text =
        type.includes("pdf") || bytes.subarray(0, 5).toString() === "%PDF-"
          ? pdfToText(bytes)
          : htmlToText(bytes.toString("utf8"), response.url || url);
      fetched = { status: response.status, text };
    }
  } catch (error) {
    fetched = { status: 0, text: `fetch failed: ${(error as Error).name}` };
  }
  writeFileSync(file, JSON.stringify({ url, ...fetched }));
  return fetched;
}

const searchCache = new Map<string, string>();

// One search through a fixed model's web plugin; only the cited results go back to the tested model.
async function webSearch(query: string): Promise<string> {
  const cached = searchCache.get(query);
  if (cached) return cached;
  const response = await fetch(`${BASE_URL}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: SEARCH_MODEL,
      plugins: [{ id: "web", max_results: 5 }],
      messages: [{ role: "user", content: query }],
      max_tokens: 16,
      usage: { include: true },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json().catch(() => ({}))) as {
    usage?: { cost?: number };
    choices?: {
      message?: { annotations?: { url_citation?: { url?: string; title?: string; content?: string } }[] };
    }[];
  };
  addCost(body.usage?.cost ?? 0);
  if (!response.ok) return JSON.stringify({ error: `search failed: ${response.status}` });
  const results = (body.choices?.[0]?.message?.annotations ?? [])
    .map((annotation) => annotation.url_citation)
    .filter((citation) => citation?.url)
    .map((citation) => ({
      title: citation?.title ?? "",
      url: citation?.url,
      snippet: (citation?.content ?? "").slice(0, 300),
    }));
  const text = JSON.stringify({ results });
  searchCache.set(query, text);
  return text;
}

function makeTools(outcome: Outcome): TurnTools {
  return {
    definitions,
    isWrite: () => false,
    async call(name, raw): Promise<ToolOutcome> {
      let args: Record<string, unknown>;
      try {
        args = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        return { ok: false, content: JSON.stringify({ error: "invalid_json" }) };
      }
      if (name === "web_search") return { ok: true, content: await webSearch(String(args.query ?? "")) };
      if (name === "fetch_url") {
        const url = String(args.url ?? "");
        if (!/^https?:\/\//.test(url)) return { ok: false, content: JSON.stringify({ error: "bad_url" }) };
        const page = Math.max(1, Number(args.page ?? 1) || 1);
        const fetched = await fetchCached(url);
        if (fetched.status < 200 || fetched.status >= 300)
          return { ok: false, content: JSON.stringify({ status: fetched.status, error: "fetch_failed" }) };
        outcome.fetchedOk.add(url);
        const pages = Math.max(1, Math.ceil(fetched.text.length / PAGE_CHARS));
        const text = fetched.text.slice((page - 1) * PAGE_CHARS, page * PAGE_CHARS);
        return { ok: true, content: JSON.stringify({ status: fetched.status, page, pages, text }) };
      }
      if (name === "propose_food") {
        outcome.proposal = args as unknown as Proposal;
        return { ok: true, content: JSON.stringify({ ok: true, message: "Shown to the user to confirm." }) };
      }
      if (name === "cannot_find") {
        outcome.cannotFind = String(args.reason ?? "");
        return { ok: true, content: JSON.stringify({ ok: true }) };
      }
      return { ok: false, content: JSON.stringify({ error: "unknown_tool" }) };
    },
  };
}

const LIMITS = {
  maxSteps: 12,
  callsPerStep: 4,
  calls: 16,
  writes: 0,
  contextChars: 300_000,
  attempts: 4,
  retryAfterMaxMs: 10_000,
};

const slug = values.model.replaceAll(/[^a-z0-9.-]+/gi, "_");
const runFile = join(values.out, `${slug}.jsonl`);
console.log(`[Lookup bench] ${values.model}: ${selected.length} cases x ${values.repeats}`);
runs: for (let repeat = 1; repeat <= Number(values.repeats); repeat++) {
  for (const benchCase of selected) {
    if (spent >= maxCost) {
      console.log(`[Lookup bench] Stopped: spent $${spent.toFixed(4)} of the $${maxCost} limit`);
      break runs;
    }
    const outcome: Outcome = { proposal: null, cannotFind: null, fetchedOk: new Set() };
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM },
      { role: "user", content: benchCase.message },
    ];
    const before = spent;
    const started = performance.now();
    const trace = await runTurn(endpoint, messages, makeTools(outcome), {
      limits: LIMITS,
      signal: AbortSignal.any([budget.signal, AbortSignal.timeout(180_000)]),
      onCompletion: (usage) => addCost(usage.cost),
    });
    const seconds = Math.round((performance.now() - started) / 100) / 10;
    const check =
      trace.stop && !outcome.proposal && !outcome.cannotFind
        ? {
            pass: false,
            reason: `stopped: ${trace.stop}${trace.upstreamError ? ` (${trace.upstreamError})` : ""}`,
          }
        : benchCase.check(outcome);
    const cost = spent - before;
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
        models_used: trace.modelsUsed,
        cost,
        proposal: outcome.proposal,
        cannot_find: outcome.cannotFind,
        calls: trace.toolCalls.map(({ name, arguments: args, ok }) => ({ name, args, ok })),
        reply: trace.reply,
      })}\n`,
    );
    console.log(
      `${check.pass ? "PASS" : "FAIL"} ${benchCase.id} #${repeat} ${seconds}s ${trace.toolCalls.length} calls $${cost.toFixed(4)} - ${check.reason}`,
    );
  }
}
console.log(`[Lookup bench] Spent $${spent.toFixed(4)}`);
