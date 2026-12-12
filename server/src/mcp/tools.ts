import {
  copyMeal,
  createFood,
  createSavedMeal,
  deleteEntries,
  getDay,
  getSummary,
  listSavedMeals,
  logFoods,
  logSavedMeal,
  quickAdd,
  type Result,
  searchFoods,
  setDay,
  type ToolDefinition,
  undo,
  updateEntry,
} from "@macros/shared";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { type DiaryService, diaryService } from "../diary/service.ts";
import type { BarcodeLookup } from "../foods/barcode-lookup.ts";
import { type FoodService, foodService } from "../foods/service.ts";
import { readDay } from "../http/diary-read.ts";
import { describeError, log } from "../log.ts";
import { type ReportService, reportService } from "../reports/service.ts";
import type { UserScope } from "../repository/index.ts";
import { type SavedMealService, savedMealService } from "../saved-meals/service.ts";
import { isScopeSatisfied } from "./gate.ts";

export interface McpCaller {
  scope: UserScope;
  timeZone: string;
  scopes: readonly string[];
}

type Output<T extends ToolDefinition> = z.infer<T["outputSchema"]>;

type ToolError = { code: string } & Record<string, unknown>;

// The services a call may use, built per call for the caller's scope and time zone.
export interface Services {
  diary: DiaryService;
  foods: FoodService;
  reports: ReportService;
  savedMeals: SavedMealService;
  read: ReadDeps;
}

export interface DiaryTool<T extends ToolDefinition = ToolDefinition> {
  tool: T;
  run(services: Services, input: z.infer<T["inputSchema"]>): Promise<Result<Output<T>, ToolError>>;
  // The text beside structuredContent. It states counts, dates, and ids only: food names, labels, and
  // notes are untrusted and stay in the structured data fields (SDD 13.1).
  summary(result: Output<T>): string;
}

type ReadDeps = Parameters<typeof readDay>[0];

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const entries = (count: number) => plural(count, "entry", "entries");
const where = (result: { date: string; time_zone: string }) => `${result.date} (${result.time_zone})`;

const define = <T extends ToolDefinition>(tool: DiaryTool<T>) => tool as unknown as DiaryTool;

export const DIARY_TOOLS: DiaryTool[] = [
  define({
    tool: logFoods,
    run: ({ diary }, input) => diary.logFoods(input),
    summary: (r) =>
      `Logged ${entries(r.items.length)} to ${r.items[0]?.meal ?? "the diary"} on ${where(r)}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: quickAdd,
    run: ({ diary }, input) => diary.quickAdd(input),
    summary: (r) => `Logged a quick add on ${where(r)}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: updateEntry,
    run: ({ diary }, input) => diary.updateEntry(input),
    summary: (r) => `Updated ${entries(r.items.length)} on ${where(r)}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: deleteEntries,
    run: ({ diary }, input) => diary.deleteEntries(input),
    summary: (r) => `Deleted ${entries(r.items.length)}. Operation ${r.operation_id}; undo reverses it.`,
  }),
  define({
    tool: copyMeal,
    run: ({ diary }, input) => diary.copyMeal(input),
    summary: (r) => `Copied ${entries(r.items.length)} to ${where(r)}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: setDay,
    run: ({ diary }, input) => diary.setDay(input),
    summary: (r) => `Saved the day details for ${where(r)}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: undo,
    run: ({ diary }, input) => diary.undo(input),
    summary: (r) =>
      `Undid operation ${r.undone_operation_id}: ${entries(r.items.length)} restored or removed. Operation ${r.operation_id}.`,
  }),
  define({
    tool: getDay,
    run: ({ read }, input) => readDay(read, input),
    summary: (r) => {
      const energy = r.totals.nutrients.energy_kcal;
      const kcal =
        energy.kind === "complete"
          ? `${energy.value} kcal`
          : energy.kind === "at_least"
            ? `at least ${energy.value} kcal`
            : "unknown energy";
      return `${where(r)}: ${entries(r.totals.entries)}, ${kcal}.`;
    },
  }),
  define({
    tool: searchFoods,
    run: ({ foods }, input) => foods.search(input),
    summary: (r) =>
      `Found ${r.foods.length} ${r.foods.length === 1 ? "food" : "foods"}. Names and servings are in the data.`,
  }),
  define({
    tool: createFood,
    run: ({ foods }, input) => foods.createFood(input),
    summary: (r) =>
      `Created a custom food, id ${r.food.food_id}, with ${r.warnings.length} ${r.warnings.length === 1 ? "warning" : "warnings"}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: listSavedMeals,
    run: ({ savedMeals }, input) => savedMeals.list(input),
    summary: (r) =>
      `Found ${plural(r.saved_meals.length, "saved meal", "saved meals")} of ${r.total} that match. Names and items are in the data.`,
  }),
  define({
    tool: logSavedMeal,
    run: ({ diary }, input) => diary.logSavedMeal(input),
    summary: (r) =>
      `Logged ${entries(r.items.length)} from saved meal ${r.saved_meal_id} to ${r.items[0]?.meal ?? "the diary"} on ${where(r)}. ${plural(r.changed_items.length, "item has", "items have")} changed food data since saving. Operation ${r.operation_id}.`,
  }),
  define({
    tool: createSavedMeal,
    run: ({ savedMeals }, input) => savedMeals.create(input),
    summary: (r) => {
      const source = r.from_diary
        ? ` from ${r.from_diary.diary_meal} on ${where(r.from_diary)}; ${plural(r.quick_add_entry_ids.length, "quick add", "quick adds")} left out`
        : "";
      return `Created saved meal ${r.saved_meal.saved_meal_id}, version ${r.saved_meal.version}, with ${plural(r.saved_meal.items.length, "item", "items")}${source}. Operation ${r.operation_id}.`;
    },
  }),
  define({
    tool: getSummary,
    // The report service adds web fields (each day's goal and adherence); the tool's schema strips them.
    run: async ({ reports }, input) => {
      const result = await reports.summary(input);
      return result.ok ? { ok: true, value: getSummary.outputSchema.parse(result.value) } : result;
    },
    summary: (r) =>
      `${r.from} to ${r.to} (${r.time_zone}): ${r.stats.logged_days} of ${r.stats.days} days logged.`,
  }),
];

// Refusals carry codes, fixed messages, ids, and numbers, never user text.
function toolError(error: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(error) }], isError: true };
}

const INTERNAL_ERROR = {
  error: "internal_error",
  message: "The tool failed on the server. Nothing was changed. Try again later.",
};

// Fixed text per issue code. Zod messages can quote the input: an unknown key's name, a bad enum
// value. The model reads this text, so it carries none of the caller's input.
const ISSUE_TEXT: Record<string, string> = {
  invalid_type: "has the wrong type",
  too_big: "is too large or too long",
  too_small: "is too small or too short",
  invalid_format: "has the wrong format",
  invalid_value: "is not an allowed value",
  invalid_union: "matches none of the allowed forms",
  unrecognized_keys: "has a field that is not allowed",
  invalid_key: "has a key that is not allowed",
  invalid_element: "has an element that is not allowed",
  not_multiple_of: "is not an allowed step",
};

// Every property name the tools' input schemas declare. A path segment outside it is the caller's
// own text, so it is replaced.
function declaredFields(schema: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) {
    for (const item of schema) declaredFields(item, into);
  } else if (schema && typeof schema === "object") {
    for (const [key, value] of Object.entries(schema)) {
      if (key === "properties" && value && typeof value === "object") {
        for (const name of Object.keys(value)) into.add(name);
      }
      declaredFields(value, into);
    }
  }
  return into;
}

// The parts of a Standard Schema (https://standardschema.dev) that the SDK calls to validate input.
interface StandardIssue {
  message: string;
  path?: ReadonlyArray<PropertyKey | { key: PropertyKey }>;
}
interface StandardProps {
  validate(value: unknown): Promise<{ value?: unknown; issues?: readonly StandardIssue[] }>;
}

// The tool's input schema, with validation issues rewritten to fixed messages and declared field
// paths. Everything else, including the advertised JSON Schema, is the original's.
export function sanitisedInput<S extends ToolDefinition["inputSchema"]>(schema: S): S {
  const standard = (schema as unknown as { "~standard": StandardProps })["~standard"];
  const fields = declaredFields(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }));
  const wrapper = Object.create(schema) as S;
  Object.defineProperty(wrapper, "~standard", {
    value: {
      ...standard,
      validate: async (value: unknown) => {
        const result = await standard.validate(value);
        if (!result.issues) return result;
        return {
          issues: result.issues.map((issue) => {
            const code = (issue as { code?: string }).code ?? "";
            return {
              // Our own refinements ("Give exactly one of query or barcode") are fixed text.
              message: code === "custom" ? issue.message : (ISSUE_TEXT[code] ?? "is not valid"),
              path: (issue.path ?? []).map((segment) => {
                const key = typeof segment === "object" ? segment.key : segment;
                return typeof key === "number" || fields.has(String(key)) ? key : "?";
              }),
            };
          }),
        };
      },
    },
  });
  return wrapper;
}

export function toolServices(
  db: Db,
  caller: Pick<McpCaller, "scope" | "timeZone">,
  options: { barcodeLookup?: BarcodeLookup; now?: () => Date } = {},
): Services {
  const deps = { db, scope: caller.scope, timeZone: caller.timeZone, now: options.now ?? (() => new Date()) };
  return {
    diary: diaryService(deps),
    foods: foodService({ ...deps, barcodeLookup: options.barcodeLookup }),
    reports: reportService(deps),
    savedMeals: savedMealService(deps),
    read: deps,
  };
}

export function registerDiaryTools(
  server: McpServer,
  db: Db,
  caller: McpCaller,
  options: { barcodeLookup?: BarcodeLookup } = {},
) {
  const granted = new Set(caller.scopes);
  for (const { tool, run, summary } of DIARY_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: sanitisedInput(tool.inputSchema),
        outputSchema: tool.outputSchema,
        annotations: { title: tool.title, ...tool.annotations },
        // Scopes are enforced here: the SDK answers 403 insufficient_scope with a step-up challenge
        // before the call runs, on both protocol versions (tests in mcp*.integration.test.ts).
        scopeChallenge: () => (isScopeSatisfied(tool.scope, granted) ? undefined : { scopes: [tool.scope] }),
      },
      async (input: unknown) => {
        let result: Awaited<ReturnType<typeof run>>;
        try {
          result = await run(toolServices(db, caller, options), input as never);
        } catch (error) {
          // The service's transaction has rolled back. The error text can hold SQL and the user's
          // own labels, so the model gets a fixed message and the log gets the class only.
          log.error("[MCP] Tool failed", { tool: tool.name, ...describeError(error) });
          return toolError(INTERNAL_ERROR);
        }
        if (!result.ok) {
          log.info("[MCP] Tool refused", { tool: tool.name, error_code: result.error.code });
          const { code, ...detail } = result.error;
          return toolError({ error: code, ...detail });
        }
        return {
          content: [{ type: "text", text: summary(result.value) }],
          structuredContent: result.value as Record<string, unknown>,
        };
      },
    );
  }
}
