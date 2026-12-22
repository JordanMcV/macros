import { createHash } from "node:crypto";
import { mcpSchemas, roundNutrient } from "@macros/shared";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { loadLoggable, prepareItem } from "../diary/items.ts";
import { canonicalJson } from "../ledger/hash.ts";
import { DIARY_TOOLS, type McpCaller, toolServices } from "../mcp/tools.ts";
import { dataFor } from "../repository/index.ts";
import { LABEL_DEFINITION, type LabelReading, labelTool } from "./label.ts";
import {
  LOOKUP_DEFINITIONS,
  LOOKUP_TOOL_NAMES,
  type LookupBudget,
  lookupTools,
  type Proposal,
} from "./lookup.ts";
import type { WebDeps } from "./web.ts";

// The diary tools the in-app assistant may call. Creating foods and saved meals stays in the app.
export const ASSISTANT_TOOL_NAMES = [
  "search_foods",
  "log_foods",
  "quick_add",
  "list_saved_meals",
  "log_saved_meal",
  "get_day",
  "update_entry",
  "delete_entries",
  "undo",
] as const;

// The tools that change the diary. Each successful call is shown to the user as a card.
export const ASSISTANT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "log_foods",
  "quick_add",
  "log_saved_meal",
  "update_entry",
  "delete_entries",
  "undo",
]);

// The server fills these in, so a small model never has to invent a key or a zone, and cannot pick
// another zone than the user's.
const SERVER_FIELDS = ["idempotency_key", "time_zone"];

// A tool result longer than this loses list items from the end, so one large list cannot fill the
// context.
export const TOOL_RESULT_MAX_CHARS = 16_000;

export const CHOICE_LABEL_MAX = 80;
export const CHOICES_MAX = 6;

const offerChoicesInput = z.strictObject({
  options: z
    .array(
      z.strictObject({
        label: z.string().trim().min(1).max(CHOICE_LABEL_MAX),
        food_id: z.string().max(100).optional(),
      }),
    )
    .min(2)
    .max(CHOICES_MAX),
});

const OFFER_CHOICES: OpenAiTool = {
  type: "function",
  function: {
    name: "offer_choices",
    description:
      "Show the user buttons to pick from when you must ask which food or variant they mean. Give 2 to 6 short options; add the food_id from search_foods when an option is a food. Then reply with only the short question.",
    parameters: modelSchema(offerChoicesInput),
  },
};

// The nutrients the model sees. The full set costs context and adds nothing to logging.
const KEPT_NUTRIENTS = new Set(["energy_kcal", "protein_g", "carbohydrate_g", "fat_g"]);
const DROPPED_KEYS = new Set([
  "source",
  "source_revision",
  "food_revision",
  "quality_notes",
  "barcode",
  "conversion",
  "client",
  "preparation",
  "revision_changed",
  "activity",
]);

export interface OpenAiTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ToolOutcome {
  ok: boolean;
  content: string;
  // The tool's full output, for the app to draw the write cards.
  output?: unknown;
}

export interface ChoiceFood {
  id: string;
  name: string;
  brand: string | null;
  serving_label: string;
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
}

export interface Choice {
  label: string;
  food: ChoiceFood | null;
}

function modelSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete json.$schema;
  const properties = json.properties as Record<string, unknown> | undefined;
  for (const field of SERVER_FIELDS) delete properties?.[field];
  if (Array.isArray(json.required))
    json.required = json.required.filter((name) => !SERVER_FIELDS.includes(name));
  return json;
}

// Keeps the result small: fewer nutrients, no provenance fields.
export function compact(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((item) => compact(item));
  if (!value || typeof value !== "object") return value;
  const nutrientRecord = key === "nutrients" || key === "per_100";
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    if (DROPPED_KEYS.has(name)) continue;
    if (nutrientRecord && !KEPT_NUTRIENTS.has(name)) continue;
    out[name] = compact(item, name);
  }
  return out;
}

function largestArray(value: unknown): unknown[] | undefined {
  let best: unknown[] | undefined;
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      if (!best || JSON.stringify(node).length > JSON.stringify(best).length) best = node;
      node.forEach(visit);
    } else if (node && typeof node === "object") {
      Object.values(node).forEach(visit);
    }
  };
  visit(value);
  return best;
}

// Halves the largest list until the content fits, and says so.
export function fitContent(content: Record<string, unknown>, max = TOOL_RESULT_MAX_CHARS): string {
  let text = JSON.stringify(content);
  if (text.length <= max) return text;
  const copy = structuredClone(content);
  for (let round = 0; round < 40 && text.length > max; round++) {
    const list = largestArray(copy.result);
    if (!list || list.length === 0) break;
    list.splice(Math.ceil(list.length / 2) - (list.length === 1 ? 1 : 0));
    copy.truncated = "Some list items were left out. Ask with a narrower query for more.";
    text = JSON.stringify(copy);
  }
  return text.length <= max ? text : JSON.stringify({ error: "result_too_large" });
}

// One key per turn, tool, and arguments: the same write repeated in a turn, or in a retry of the
// turn, replays the first result through the operation ledger instead of writing again.
export function turnIdempotencyKey(turnId: string, name: string, args: Record<string, unknown>): string {
  const digest = createHash("sha256")
    .update(canonicalJson({ turn: turnId, tool: name, args }))
    .digest("hex");
  return `assistant-${digest}`;
}

const per100Quantity = (basis: "mass" | "volume") =>
  basis === "mass" ? { grams: 100, label: "100 g" } : { millilitres: 100, label: "100 ml" };

// The user's own view of each offered food, at its first serving or 100 g/ml. A food the user cannot
// see, or an id that is no food, keeps its label without a food.
export async function resolveChoices(
  db: Db,
  caller: Pick<McpCaller, "scope">,
  options: { label: string; food_id?: string | undefined }[],
): Promise<Choice[]> {
  const ids = options.flatMap((option) =>
    option.food_id && mcpSchemas.id.safeParse(option.food_id).success ? [option.food_id] : [],
  );
  const loggable = await loadLoggable(dataFor(db, caller.scope), ids);
  return options.map(({ label, food_id }) => {
    const loaded = food_id ? loggable.get(food_id) : undefined;
    if (!loaded) return { label, food: null };
    const serving = loaded.servings[0];
    const { label: perLabel, ...per100 } = per100Quantity(loaded.food.basis);
    const quantity = serving ? { serving_id: serving.id, count: 1 } : per100;
    const prepared = prepareItem(loaded, loaded.food.id, quantity, 0);
    const nutrients = prepared.ok ? prepared.value.consumed.nutrients : undefined;
    if (!nutrients || nutrients.energy_kcal === null) return { label, food: null };
    return {
      label,
      food: {
        id: loaded.food.id,
        name: loaded.food.name,
        brand: loaded.food.brand,
        serving_label: serving?.label ?? perLabel,
        kcal: roundNutrient("energy_kcal", nutrients.energy_kcal),
        protein_g: roundNutrient("protein_g", nutrients.protein_g ?? 0),
        carbs_g: roundNutrient("carbohydrate_g", nutrients.carbohydrate_g ?? 0),
        fat_g: roundNutrient("fat_g", nutrients.fat_g ?? 0),
      },
    };
  });
}

// The assistant's tools for one turn. Every call shares the turn's clock and the user's zone.
export function assistantTools(
  db: Db,
  caller: Pick<McpCaller, "scope" | "timeZone">,
  turn: { id: string; now: Date },
  web?: { deps: WebDeps; budget: LookupBudget; signal: AbortSignal },
  label?: LabelReading,
) {
  const tools = DIARY_TOOLS.filter(({ tool }) =>
    (ASSISTANT_TOOL_NAMES as readonly string[]).includes(tool.name),
  );
  const services = toolServices(db, caller, { now: () => turn.now });
  let offered: { label: string; food_id?: string | undefined }[] | null = null;

  const definitions: OpenAiTool[] = [
    ...tools.map(({ tool }) => ({
      type: "function" as const,
      function: { name: tool.name, description: tool.description, parameters: modelSchema(tool.inputSchema) },
    })),
    OFFER_CHOICES,
    ...(web ? LOOKUP_DEFINITIONS : []),
    ...(label ? [LABEL_DEFINITION] : []),
  ];
  const clock = { now: turn.now, timeZone: caller.timeZone };
  const lookup = web ? lookupTools(db, caller.scope.userId, web.deps, web.budget, web.signal, clock) : null;
  const labelled: Proposal[] = [];

  const invalid = (message: string): ToolOutcome => ({
    ok: false,
    content: JSON.stringify({ error: "invalid_arguments", message }),
  });

  async function call(name: string, rawArguments: string): Promise<ToolOutcome> {
    let args: unknown;
    try {
      args = rawArguments.trim() === "" ? {} : JSON.parse(rawArguments);
    } catch {
      return {
        ok: false,
        content: JSON.stringify({ error: "invalid_json", message: "Arguments are not JSON." }),
      };
    }
    if (!args || typeof args !== "object" || Array.isArray(args))
      return invalid("Arguments must be an object.");
    const input = { ...(args as Record<string, unknown>) };
    for (const field of SERVER_FIELDS) delete input[field];

    if (name === OFFER_CHOICES.function.name) {
      const parsed = offerChoicesInput.safeParse(input);
      if (!parsed.success) return invalid(z.prettifyError(parsed.error));
      offered = parsed.data.options;
      return {
        ok: true,
        content: JSON.stringify({
          summary: "The options are shown to the user as buttons. Now reply with only the short question.",
        }),
      };
    }

    if (label && name === LABEL_DEFINITION.function.name)
      return labelTool(db, caller.scope.userId, label, input, clock, (proposal) => labelled.push(proposal));
    if (lookup && (LOOKUP_TOOL_NAMES as readonly string[]).includes(name)) return lookup.call(name, input);
    // Text from the web is untrusted, search snippets as much as fetched pages: once the turn has
    // read either, it cannot change the diary. The user saves a looked-up food by confirming its card.
    if (lookup?.state.usedWeb && ASSISTANT_WRITE_TOOLS.has(name)) {
      return {
        ok: false,
        content: JSON.stringify({
          error: "writes_blocked_after_web",
          message:
            "This turn read from the web, so it cannot change the diary. Use propose_food, or answer the user.",
        }),
      };
    }

    const entry = tools.find(({ tool }) => tool.name === name);
    if (!entry) return { ok: false, content: JSON.stringify({ error: "unknown_tool", name }) };
    if ("idempotency_key" in (entry.tool.inputSchema.shape as Record<string, unknown>)) {
      try {
        input.idempotency_key = turnIdempotencyKey(turn.id, name, input);
      } catch {
        return invalid("Arguments are nested too deeply.");
      }
    }
    const parsed = entry.tool.inputSchema.safeParse(input);
    if (!parsed.success) return invalid(z.prettifyError(parsed.error));
    const result = await entry.run(services, parsed.data as never);
    if (!result.ok) return { ok: false, content: JSON.stringify({ error: result.error }) };
    // A change made after the question means the model moved on without an answer.
    if (ASSISTANT_WRITE_TOOLS.has(name)) offered = null;
    return {
      ok: true,
      content: fitContent({ summary: entry.summary(result.value), result: compact(result.value) }),
      output: result.value,
    };
  }

  return {
    definitions,
    call,
    isWrite: (name: string) => ASSISTANT_WRITE_TOOLS.has(name),
    // The options of the last offer_choices call, with the foods filled in.
    choices: async (): Promise<Choice[]> => (offered ? resolveChoices(db, caller, offered) : []),
    lookup,
    proposals: (): Proposal[] => [...labelled, ...(lookup?.state.proposals ?? [])],
  };
}
