import { mcpSchemas, resolveDate } from "@macros/shared";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { type AssistantProposal, assistantProposals } from "../db/schema.ts";
import type { OpenAiTool, ToolOutcome } from "./tools.ts";
import { WEB_LIMITS, type WebDeps } from "./web.ts";

export const LOOKUP_TOOL_NAMES = ["web_search", "fetch_url", "propose_food"] as const;

const nullableAmount = z.number().nonnegative().max(5000).nullable();

export const proposeFoodInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  brand: z.string().trim().min(1).max(100).nullable(),
  serving_name: z.string().trim().min(1).max(60),
  serving_grams: z.number().positive().max(5000).nullable(),
  kcal: z.number().nonnegative().max(10_000),
  protein_g: nullableAmount,
  carbs_g: nullableAmount,
  fat_g: nullableAmount,
  source_url: z.string().max(2000),
  source_kind: z.enum(["official", "third_party"]),
  meal: mcpSchemas.meal.nullable(),
  date: mcpSchemas.dateInput.nullable(),
});

const searchInput = z.strictObject({ query: z.string().trim().min(2).max(200) });
const fetchInput = z.strictObject({
  url: z.string().max(2000),
  page: z.number().int().min(1).max(50).optional(),
});

export const definition = (name: string, description: string, schema: z.ZodType): OpenAiTool => {
  const parameters = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  delete parameters.$schema;
  return { type: "function", function: { name, description, parameters } };
};

export const LOOKUP_DEFINITIONS: OpenAiTool[] = [
  definition(
    "web_search",
    `Search the web for a restaurant's or brand's own nutrition page or PDF. At most ${WEB_LIMITS.searches} searches in a turn. Returns titles, URLs and snippets.`,
    searchInput,
  ),
  definition(
    "fetch_url",
    `Read a public https page or PDF as text, with its links. Long text comes in pages of ${WEB_LIMITS.pageChars} characters, starting at page 1. At most ${WEB_LIMITS.fetches} fetches in a turn, each page counting as one.`,
    fetchInput,
  ),
  definition(
    "propose_food",
    "Show the user a food read from a fetched page, for them to save and log with one tap. Values are for one serving of the size the user named. Use null for any value the source does not give. source_url must be a URL you fetched. meal and date are the meal and day the user named, else null. This saves nothing; the user confirms.",
    proposeFoodInput,
  ),
];

export interface LookupBudget {
  // Dollars this turn may spend once it uses the web, counting every completion of the turn.
  turnUsd: number;
  // What is left of the user's daily lookup allowance.
  remainingUsd: number;
}

export interface Proposal extends AssistantProposal {
  id: string;
}

// The clock of the turn, to resolve the day the user named.
export interface TurnClock {
  now: Date;
  timeZone: string;
}

// The day of a proposal as an ISO date, so a card saved after midnight still logs to the day it shows.
export function proposalDate(input: string | null, clock: TurnClock): string | null {
  if (input === null) return null;
  const resolved = resolveDate(input, clock.now, clock.timeZone);
  if (!resolved.ok) throw new RangeError(resolved.error.message);
  return resolved.value.date;
}

export interface LookupState {
  searches: number;
  fetches: number;
  // URLs fetched with a 2xx status, as asked and as finally served.
  fetched: Set<string>;
  // Model and search cost of the whole turn.
  cost: number;
  usedWeb: boolean;
  proposals: Proposal[];
}

export const refuse = (error: string, message: string): ToolOutcome => ({
  ok: false,
  content: JSON.stringify({ error, message }),
});

export function lookupTools(
  db: Db,
  userId: string,
  deps: WebDeps,
  budget: LookupBudget,
  signal: AbortSignal,
  clock: TurnClock,
) {
  const state: LookupState = {
    searches: 0,
    fetches: 0,
    fetched: new Set(),
    cost: 0,
    usedWeb: false,
    proposals: [],
  };
  const overBudget = () => state.usedWeb && state.cost >= Math.min(budget.turnUsd, budget.remainingUsd);
  const stopMessage =
    "Stop looking. Call propose_food with what you read, or tell the user you could not find it.";

  async function call(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    if (name === "web_search" || name === "fetch_url") {
      if (budget.remainingUsd <= 0)
        return refuse("daily_lookup_limit", `The daily lookup allowance is used up. ${stopMessage}`);
      if (overBudget()) return refuse("lookup_budget", `This lookup has used its budget. ${stopMessage}`);
    }
    if (name === "web_search") {
      const parsed = searchInput.safeParse(args);
      if (!parsed.success) return refuse("invalid_arguments", z.prettifyError(parsed.error));
      if (state.searches >= WEB_LIMITS.searches)
        return refuse("search_limit", `No more searches. ${stopMessage}`);
      state.searches += 1;
      state.usedWeb = true;
      try {
        const { results, cost } = await deps.search(parsed.data.query, signal);
        state.cost += cost;
        return { ok: true, content: JSON.stringify({ results }) };
      } catch (error) {
        state.cost += (error as { cost?: number }).cost ?? 0;
        return refuse("search_failed", "The search failed.");
      }
    }
    if (name === "fetch_url") {
      const parsed = fetchInput.safeParse(args);
      if (!parsed.success) return refuse("invalid_arguments", z.prettifyError(parsed.error));
      if (state.fetches >= WEB_LIMITS.fetches)
        return refuse("fetch_limit", `No more fetches. ${stopMessage}`);
      state.fetches += 1;
      state.usedWeb = true;
      const { url } = parsed.data;
      const page = parsed.data.page ?? 1;
      let fetched: Awaited<ReturnType<WebDeps["fetchPage"]>>;
      try {
        fetched = await deps.fetchPage(url, signal);
      } catch {
        return refuse("fetch_failed", "The page could not be fetched.");
      }
      if (fetched.status < 200 || fetched.status >= 300) {
        const blocked = fetched.status === 401 || fetched.status === 403 || fetched.status === 429;
        return refuse(
          blocked ? "blocked" : "fetch_failed",
          blocked
            ? `The site refused the request (status ${fetched.status}). Do not try other pages of this site; tell the user you could not read it.`
            : `The page could not be fetched (status ${fetched.status}). ${fetched.status === 0 ? fetched.text : ""}`.trim(),
        );
      }
      state.fetched.add(url);
      state.fetched.add(fetched.url);
      const pages = Math.max(1, Math.ceil(fetched.text.length / WEB_LIMITS.pageChars));
      const text = fetched.text.slice((page - 1) * WEB_LIMITS.pageChars, page * WEB_LIMITS.pageChars);
      return { ok: true, content: JSON.stringify({ url: fetched.url, page, pages, text }) };
    }
    if (name === "propose_food") {
      const parsed = proposeFoodInput.safeParse(args);
      if (!parsed.success) return refuse("invalid_arguments", z.prettifyError(parsed.error));
      if (!state.fetched.has(parsed.data.source_url))
        return refuse(
          "source_not_fetched",
          "source_url must be a URL you fetched in this turn. Fetch it first, or tell the user you could not find it.",
        );
      const proposal = { ...parsed.data, date: proposalDate(parsed.data.date, clock) };
      const [row] = await db
        .insert(assistantProposals)
        .values({ userId, proposal })
        .returning({ id: assistantProposals.id });
      if (!row) throw new Error("Proposal insert returned no row");
      state.proposals.push({ id: row.id, ...proposal });
      return {
        ok: true,
        content: JSON.stringify({
          summary:
            "The food is shown to the user as a card to save and log. Now reply in one short sentence.",
        }),
      };
    }
    return refuse("unknown_tool", name);
  }

  return {
    state,
    call,
    addCost: (cost: number) => {
      state.cost += cost;
    },
  };
}
