import {
  copyMeal,
  deleteEntries,
  getDay,
  logFoods,
  quickAdd,
  type Result,
  setDay,
  type ToolDefinition,
  undo,
  updateEntry,
} from "@macros/shared";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { Db } from "../db/client.ts";
import { type DiaryError, type DiaryService, diaryService } from "../diary/service.ts";
import { readDay } from "../http/diary-read.ts";
import { log } from "../log.ts";
import type { UserScope } from "../repository/index.ts";
import { isScopeSatisfied } from "./gate.ts";

export interface McpCaller {
  scope: UserScope;
  timeZone: string;
  scopes: readonly string[];
}

type Output<T extends ToolDefinition> = z.infer<T["outputSchema"]>;

interface DiaryTool<T extends ToolDefinition = ToolDefinition> {
  tool: T;
  run(
    diary: DiaryService,
    input: z.infer<T["inputSchema"]>,
    deps: ReadDeps,
  ): Promise<Result<Output<T>, DiaryError>>;
  // The text beside structuredContent. It states counts, dates, and ids only: food names, labels, and
  // notes are untrusted and stay in the structured data fields (SDD 13.1).
  summary(result: Output<T>): string;
}

type ReadDeps = Parameters<typeof readDay>[0];

const entries = (count: number) => `${count} ${count === 1 ? "entry" : "entries"}`;
const where = (result: { date: string; time_zone: string }) => `${result.date} (${result.time_zone})`;

const define = <T extends ToolDefinition>(tool: DiaryTool<T>) => tool as unknown as DiaryTool;

export const DIARY_TOOLS: DiaryTool[] = [
  define({
    tool: logFoods,
    run: (diary, input) => diary.logFoods(input),
    summary: (r) =>
      `Logged ${entries(r.items.length)} to ${r.items[0]?.meal ?? "the diary"} on ${where(r)}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: quickAdd,
    run: (diary, input) => diary.quickAdd(input),
    summary: (r) => `Logged a quick add on ${where(r)}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: updateEntry,
    run: (diary, input) => diary.updateEntry(input),
    summary: (r) => `Updated ${entries(r.items.length)} on ${where(r)}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: deleteEntries,
    run: (diary, input) => diary.deleteEntries(input),
    summary: (r) => `Deleted ${entries(r.items.length)}. Operation ${r.operation_id}; undo reverses it.`,
  }),
  define({
    tool: copyMeal,
    run: (diary, input) => diary.copyMeal(input),
    summary: (r) => `Copied ${entries(r.items.length)} to ${where(r)}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: setDay,
    run: (diary, input) => diary.setDay(input),
    summary: (r) => `Saved the day details for ${where(r)}. Operation ${r.operation_id}.`,
  }),
  define({
    tool: undo,
    run: (diary, input) => diary.undo(input),
    summary: (r) =>
      `Undid operation ${r.undone_operation_id}: ${entries(r.items.length)} restored or removed. Operation ${r.operation_id}.`,
  }),
  define({
    tool: getDay,
    run: (_diary, input, deps) => readDay(deps, input),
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
];

// Refusals carry codes, fixed messages, ids, and numbers, never user text.
function toolError(error: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(error) }], isError: true };
}

export function registerDiaryTools(server: McpServer, db: Db, caller: McpCaller) {
  const granted = new Set(caller.scopes);
  for (const { tool, run, summary } of DIARY_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        annotations: { title: tool.title, ...tool.annotations },
        // Scopes are enforced here: the SDK answers 403 insufficient_scope with a step-up challenge
        // before the call runs, on both protocol versions (tests in mcp*.integration.test.ts).
        scopeChallenge: () => (isScopeSatisfied(tool.scope, granted) ? undefined : { scopes: [tool.scope] }),
      },
      async (input: unknown) => {
        const deps = { db, scope: caller.scope, timeZone: caller.timeZone, now: () => new Date() };
        const result = await run(diaryService(deps), input as never, deps);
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
