import {
  createSavedMeal as createSavedMealTool,
  deleteSavedMeal as deleteSavedMealSchema,
  editSavedMeal as editSavedMealSchema,
  listSavedMeals as listSavedMealsTool,
  mcpSchemas,
  type Quantity,
  type Result,
} from "@macros/shared";
import { z } from "zod";
import { lockProfile } from "../auth/epoch.ts";
import { loadLoggable, prepareItem, quantityFromItem } from "../diary/items.ts";
import { quantityOf } from "../diary/present.ts";
import type { DiaryError } from "../diary/service.ts";
import { runOperation } from "../ledger/run.ts";
import { log } from "../log.ts";
import { type DataAccess, dataFor, type Executor, type UserScope } from "../repository/index.ts";
import type { SavedMeal, SavedMealItem, SavedMealItemInput } from "../repository/saved-meals.ts";
import {
  itemColumns,
  presentSavedMealDetail,
  presentSavedMeals,
  type SavedMealDetail,
  type SavedMealOutput,
} from "./present.ts";

export interface SavedMealServiceDeps {
  db: Executor;
  scope: UserScope;
  // The profile time zone, used when a create from a diary meal names no time_zone.
  timeZone: string;
  now: () => Date;
}

type Input<T extends { inputSchema: z.ZodType }> = z.input<T["inputSchema"]>;
type CreateOutput = z.infer<typeof createSavedMealTool.outputSchema>;
type ListOutput = z.infer<typeof listSavedMealsTool.outputSchema>;
type DeleteOutput = z.infer<typeof deleteSavedMealSchema.outputSchema>;
type Outcome<T> = Promise<Result<T, DiaryError>>;

// An item to check: from a request, or from a diary entry when created from a diary meal.
interface ItemSource {
  foodId: string;
  quantity: Quantity;
  entryId?: string;
  // An edit names the existing item it changes or keeps.
  itemId?: string;
}

const PAGE_SIZE = mcpSchemas.MAX_LIST_SAVED_MEALS;

const failure = (error: DiaryError) => ({ ok: false as const, error });
const invalid = (error: z.ZodError) => failure({ code: "invalid_request", message: z.prettifyError(error) });
const notFound = (): DiaryError => ({ code: "not_found", message: "No saved meal with this id." });
const versionConflict = (current: number): DiaryError => ({
  code: "version_conflict",
  message: "The saved meal changed since you read it. Read it again.",
  current_version: current,
});
const nameTaken = (): DiaryError => ({
  code: "name_taken",
  message: "Another saved meal has this name. Choose a different name.",
});

// Saved meals (SDD 10.7). Create is a ledger operation for idempotency; edit and delete have no MCP
// tool and use the saved meal's version. Logging is diaryService().logSavedMeal.
export function savedMealService(deps: SavedMealServiceDeps) {
  const { db, scope } = deps;

  // One snapshot, so a saved meal, its items, and their foods agree.
  const read = <T>(work: (data: DataAccess) => Promise<T>) =>
    db.transaction((tx) => work(dataFor(tx, scope)), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });

  async function presentOne(data: DataAccess, row: SavedMeal): Promise<SavedMealOutput> {
    const [presented] = await presentSavedMeals(data, [row]);
    if (!presented) {
      throw new Error("A saved meal presented no output");
    }
    return presented;
  }

  return {
    async list(raw: Input<typeof listSavedMealsTool>, offset = 0): Outcome<ListOutput> {
      const parsed = listSavedMealsTool.inputSchema.safeParse(raw);
      if (!parsed.success) {
        return invalid(parsed.error);
      }
      if (!Number.isInteger(offset) || offset < 0 || offset >= mcpSchemas.MAX_SAVED_MEALS) {
        return failure({
          code: "invalid_request",
          message: `offset must be an integer from 0 to ${mcpSchemas.MAX_SAVED_MEALS - 1}.`,
        });
      }
      const { name, saved_meal_ids: ids } = parsed.data;
      return {
        ok: true,
        value: await read(async (data) => {
          const page = await data.savedMeals.list(
            { ...(name !== undefined ? { name } : {}), ...(ids !== undefined ? { ids } : {}) },
            { limit: PAGE_SIZE, offset },
          );
          return { saved_meals: await presentSavedMeals(data, page.rows), total: page.total };
        }),
      };
    },

    async get(id: string): Outcome<SavedMealDetail> {
      if (!mcpSchemas.id.safeParse(id).success) {
        return failure(notFound());
      }
      const presented = await read(async (data) => {
        const row = await data.savedMeals.get(id);
        return row ? presentSavedMealDetail(data, row) : null;
      });
      return presented ? { ok: true, value: presented } : failure(notFound());
    },

    // At most MAX_SAVED_MEALS live saved meals per user, counted under a lock on the user's profile
    // row, so two creates cannot both take the last place. Not undoable.
    async create(raw: Input<typeof createSavedMealTool>): Outcome<CreateOutput> {
      const parsed = createSavedMealTool.inputSchema.safeParse(raw);
      if (!parsed.success) {
        return invalid(parsed.error);
      }
      const input = parsed.data;
      const outcome = await runOperation<CreateOutput | DiaryError>(db, scope, {
        kind: "create_saved_meal",
        idempotencyKey: input.idempotency_key,
        request: input,
        ...(input.from_date !== undefined
          ? { date: { input: input.from_date, timeZone: input.time_zone ?? deps.timeZone } }
          : {}),
        now: deps.now(),
        mutate: async ({ tx, data, operationId, resolved }) => {
          const reject = (error: DiaryError) => ({ status: "rejected" as const, result: error });
          if (!(await lockProfile(tx, scope.userId))) {
            throw new Error("The user has no profile row to lock");
          }
          if ((await data.savedMeals.countLive()) >= mcpSchemas.MAX_SAVED_MEALS) {
            return reject({
              code: "saved_meal_limit",
              message: `You have ${mcpSchemas.MAX_SAVED_MEALS} saved meals, the most allowed. Delete one first.`,
              limit: mcpSchemas.MAX_SAVED_MEALS,
            });
          }
          if (await data.savedMeals.nameTaken(input.name)) {
            return reject(nameTaken());
          }
          let sources: ItemSource[];
          let quickAdds: string[] = [];
          if (input.items !== undefined) {
            sources = input.items.map((item) => ({ foodId: item.food_id, quantity: quantityFromItem(item) }));
          } else {
            const date = resolved ?? required("resolved date");
            const entries = (await data.entries.listForDates(date.date, date.date)).filter(
              (entry) => entry.meal === input.diary_meal,
            );
            quickAdds = entries.filter((entry) => entry.foodId === null).map((entry) => entry.id);
            sources = entries.flatMap((entry) => {
              const quantity = quantityOf(entry);
              return entry.foodId && quantity ? [{ foodId: entry.foodId, quantity, entryId: entry.id }] : [];
            });
            // Nothing is truncated: the user picks a smaller diary meal or adds items by hand.
            if (sources.length === 0 || sources.length > mcpSchemas.MAX_SAVED_MEAL_ITEMS) {
              return reject({
                code: sources.length === 0 ? "no_items" : "too_many_items",
                message: `The diary meal has ${sources.length} food entries. A saved meal needs 1 to ${mcpSchemas.MAX_SAVED_MEAL_ITEMS}; quick adds cannot be saved.`,
                food_entries: sources.length,
                quick_add_entry_ids: quickAdds,
              });
            }
          }
          const items = await checkItems(data, sources);
          if (!items.ok) {
            return reject(items.error);
          }
          const created = await data.savedMeals.create(input.name, items.value);
          log.info("[Saved meals] Created a saved meal", {
            saved_meal_id: created.savedMeal.id,
            items: created.items.length,
          });
          return {
            status: "applied",
            affected: [],
            result: {
              operation_id: operationId,
              saved_meal: await presentOne(data, created.savedMeal),
              from_diary:
                resolved && input.diary_meal
                  ? { date: resolved.date, time_zone: resolved.time_zone, diary_meal: input.diary_meal }
                  : null,
              quick_add_entry_ids: quickAdds,
            },
          };
        },
      });
      if (!outcome.ok) {
        return failure({ ...outcome.error });
      }
      return outcome.value.status === "rejected"
        ? failure(outcome.value.result as DiaryError)
        : { ok: true, value: outcome.value.result as CreateOutput };
    },

    // Renames, replaces the whole item list, or both, in one transaction. Not undoable.
    async edit(id: string, raw: z.input<typeof editSavedMealSchema.inputSchema>): Outcome<SavedMealOutput> {
      const parsed = editSavedMealSchema.inputSchema.safeParse(raw);
      if (!parsed.success) {
        return invalid(parsed.error);
      }
      if (!mcpSchemas.id.safeParse(id).success) {
        return failure(notFound());
      }
      const input = parsed.data;
      return db.transaction(async (tx): Outcome<SavedMealOutput> => {
        const data = dataFor(tx, scope);
        // The lock that creates and food edits take, always first: two names cannot both pass the
        // check, and a serving cannot be retired between the check of an item and its insert.
        await lockProfile(tx, scope.userId);
        const current = await data.savedMeals.lock(id);
        const items = current ? await data.savedMeals.items([current.id]) : [];
        if (!current || current.deletedAt) {
          return failure(notFound());
        }
        if (current.version !== input.version) {
          return failure(versionConflict(current.version));
        }
        if (input.name !== undefined && input.name !== current.name) {
          if (await data.savedMeals.nameTaken(input.name, current.id)) {
            return failure(nameTaken());
          }
        }
        let replacement: SavedMealItemInput[] | undefined;
        if (input.items !== undefined) {
          const checked = await checkItems(
            data,
            input.items.map((item) => ({
              foodId: item.food_id,
              quantity: quantityFromItem(item),
              ...(item.item_id ? { itemId: item.item_id } : {}),
            })),
            items,
          );
          if (!checked.ok) {
            return checked;
          }
          replacement = checked.value;
        }
        const updated = await data.savedMeals.update(current.id, current.version, {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(replacement !== undefined ? { items: replacement } : {}),
        });
        if (!updated) {
          throw new Error("A locked saved meal changed during an edit");
        }
        return { ok: true, value: await presentOne(data, updated) };
      });
    },

    // Sets deleted_at. Logged entries do not change (SDD 10.7).
    async delete(id: string, raw: z.input<typeof deleteSavedMealSchema.inputSchema>): Outcome<DeleteOutput> {
      const parsed = deleteSavedMealSchema.inputSchema.safeParse(raw);
      if (!parsed.success) {
        return invalid(parsed.error);
      }
      if (!mcpSchemas.id.safeParse(id).success) {
        return failure(notFound());
      }
      const input = parsed.data;
      return db.transaction(async (tx): Outcome<DeleteOutput> => {
        const data = dataFor(tx, scope);
        const current = await data.savedMeals.lock(id);
        if (!current || current.deletedAt) {
          return failure(notFound());
        }
        if (current.version !== input.version) {
          return failure(versionConflict(current.version));
        }
        const deleted = await data.savedMeals.update(current.id, current.version, { deleted: true });
        if (!deleted) {
          throw new Error("A locked saved meal changed during a delete");
        }
        return { ok: true, value: { saved_meal_id: deleted.id, version: deleted.version, deleted: true } };
      });
    },
  };
}

export type SavedMealService = ReturnType<typeof savedMealService>;

// An item with an item_id must be one of `previous`, the locked saved meal's items, and keeps that id.
// When its food and quantity are unchanged, it keeps its stored fingerprint and is not checked again,
// so the user can replace unavailable items one at a time; the log and the preview still refuse it.
// Every new or changed item must pass the checks log_foods makes, with the food visible to the user
// now (SDD 10.6), and takes the food's current fingerprint.
async function checkItems(
  data: DataAccess,
  sources: readonly ItemSource[],
  previous: readonly SavedMealItem[] = [],
): Promise<Result<SavedMealItemInput[], DiaryError>> {
  const byId = new Map(previous.map((item) => [item.id, item]));
  const unknown = sources.findIndex((source) => source.itemId !== undefined && !byId.has(source.itemId));
  if (unknown >= 0) {
    return failure({
      code: "item_not_found",
      message: `The item at position ${unknown} names an item_id that this saved meal does not have.`,
      item: unknown,
      item_id: sources[unknown]?.itemId,
    });
  }
  const unchanged = (source: ItemSource) => {
    const kept = source.itemId === undefined ? undefined : byId.get(source.itemId);
    const columns = itemColumns(source.quantity);
    return kept !== undefined &&
      kept.foodId === source.foodId &&
      kept.quantityUnit === columns.quantityUnit &&
      kept.quantity === columns.quantity &&
      kept.servingId === columns.servingId
      ? kept
      : undefined;
  };
  const loggable = await loadLoggable(
    data,
    sources.filter((source) => !unchanged(source)).map((source) => source.foodId),
  );
  const items: SavedMealItemInput[] = [];
  for (const [index, source] of sources.entries()) {
    const columns = itemColumns(source.quantity);
    const same = unchanged(source);
    if (same) {
      items.push({ id: same.id, foodId: source.foodId, ...columns, foodRevision: same.foodRevision });
      continue;
    }
    const prepared = prepareItem(loggable.get(source.foodId), source.foodId, source.quantity, index);
    if (!prepared.ok) {
      return failure({ ...prepared.error, ...(source.entryId ? { entry_id: source.entryId } : {}) });
    }
    items.push({
      ...(source.itemId ? { id: source.itemId } : {}),
      foodId: source.foodId,
      ...columns,
      foodRevision: prepared.value.fingerprint,
    });
  }
  return { ok: true, value: items };
}

function required(what: string): never {
  throw new Error(`Missing ${what}`);
}
