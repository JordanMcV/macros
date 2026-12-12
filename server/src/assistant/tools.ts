import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { DIARY_TOOLS, type McpCaller, toolServices } from "../mcp/tools.ts";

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
export const ASSISTANT_WRITE_TOOLS = new Set([
  "log_foods",
  "quick_add",
  "log_saved_meal",
  "update_entry",
  "delete_entries",
  "undo",
]);

// The server fills these in, so a small model never has to invent a key or a zone.
const SERVER_FIELDS = ["idempotency_key", "time_zone"];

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

export function assistantTools(db: Db, caller: Pick<McpCaller, "scope" | "timeZone">) {
  const tools = DIARY_TOOLS.filter(({ tool }) =>
    (ASSISTANT_TOOL_NAMES as readonly string[]).includes(tool.name),
  );

  const definitions: OpenAiTool[] = tools.map(({ tool }) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: modelSchema(tool.inputSchema) },
  }));

  async function call(name: string, rawArguments: string): Promise<ToolOutcome> {
    const entry = tools.find(({ tool }) => tool.name === name);
    if (!entry) return { ok: false, content: JSON.stringify({ error: "unknown_tool", name }) };
    let args: unknown;
    try {
      args = rawArguments.trim() === "" ? {} : JSON.parse(rawArguments);
    } catch {
      return {
        ok: false,
        content: JSON.stringify({ error: "invalid_json", message: "Arguments are not JSON." }),
      };
    }
    const shape = entry.tool.inputSchema.shape as Record<string, unknown>;
    const input = { ...(args as Record<string, unknown>) };
    if ("idempotency_key" in shape) input.idempotency_key = randomUUID();
    const parsed = entry.tool.inputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        content: JSON.stringify({ error: "invalid_arguments", message: z.prettifyError(parsed.error) }),
      };
    }
    const result = await entry.run(toolServices(db, caller), parsed.data as never);
    if (!result.ok) return { ok: false, content: JSON.stringify({ error: result.error }) };
    return {
      ok: true,
      content: JSON.stringify({ summary: entry.summary(result.value), result: compact(result.value) }),
      output: result.value,
    };
  }

  return { definitions, call };
}
