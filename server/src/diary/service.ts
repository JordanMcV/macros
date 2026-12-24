import {
  copyMeal as copyMealTool,
  deleteEntries as deleteEntriesTool,
  deriveNutrients,
  editConsumed,
  logFoods as logFoodsTool,
  logSavedMeal as logSavedMealTool,
  quickAdd as quickAddTool,
  type Result,
  resolveDate,
  setDay as setDayTool,
  undo as undoTool,
  updateEntry as updateEntryTool,
} from "@macros/shared";
import { z } from "zod";
import { type MutationContext, type OperationKind, runOperation } from "../ledger/run.ts";
import type { DayPatch, Entry, EntryInput, EntryPatch } from "../repository/diary.ts";
import type { DataAccess, Executor, UserScope } from "../repository/index.ts";
import { savedItemQuantity } from "../saved-meals/present.ts";
import {
  entryRow,
  insertEntries,
  lockLoggable,
  type PreparedItem,
  prepareItem,
  quantityFromItem,
} from "./items.ts";
import { nutrientColumns, presentEntry, quantityColumns, servingOf, summariseDay } from "./present.ts";

export interface DiaryServiceDeps {
  db: Executor;
  scope: UserScope;
  // The profile time zone, used when a request names no time_zone.
  timeZone: string;
  now: () => Date;
}

export type DiaryError = { code: string; message: string } & Record<string, unknown>;

type Output<T extends { outputSchema: z.ZodType }> = z.infer<T["outputSchema"]>;
type Input<T extends { inputSchema: z.ZodType }> = z.input<T["inputSchema"]>;

const UNDOABLE = new Set<OperationKind>([
  "log_foods",
  "log_saved_meal",
  "quick_add",
  "update_entry",
  "delete_entries",
  "copy_meal",
  "undo",
]);
const RESTORED_FIELDS = [
  "localDate",
  "meal",
  "servingId",
  "quantity",
  "quantityUnit",
  "amount",
  "energyKcal",
  "energyKj",
  "fatG",
  "saturatesG",
  "carbohydrateG",
  "sugarsG",
  "fibreG",
  "proteinG",
  "saltG",
  "basisSnapshot",
  "conversion",
  "foodLabel",
  "servingLabel",
  "sourceRevision",
  "normaliserVersion",
  "resolvedTimeZone",
] as const satisfies ReadonlyArray<keyof EntryPatch>;
const COPIED_FIELDS = [
  ...RESTORED_FIELDS.filter((field) => field !== "localDate" && field !== "meal"),
  "foodId",
] as const;

// Every diary entry operation's stored result states its date (the MCP output schemas require it).
const reportedDate = z.object({ date: z.string() });

// Locking the days, then the entries, retries this many times when an entry moved in between.
const DAY_LOCK_ATTEMPTS = 3;

class StaleDayLock extends Error {}

// Every locked entry must be on a day this transaction already holds; otherwise retry.
function assertDaysLocked(entries: readonly Entry[], lockedDays: readonly string[]): void {
  if (entries.some((entry) => !lockedDays.includes(entry.localDate))) {
    throw new StaleDayLock("An entry moved to another day before it was locked");
  }
}

// The versions an operation left on its entries, read from its stored result.
const leftVersions = z.object({ items: z.array(z.object({ entry_id: z.string(), version: z.number() })) });

const reject = (error: DiaryError) => ({ status: "rejected" as const, result: error });

// Every write goes through the ledger and returns the matching MCP tool's structuredContent
// (SDD 13.1). Deterministic refusals are stored as rejected operations and replayed as errors.
export function diaryService(deps: DiaryServiceDeps) {
  const { db, scope } = deps;

  async function execute<T extends { inputSchema: z.ZodType; outputSchema: z.ZodType }>(
    tool: T,
    kind: OperationKind,
    rawInput: Input<T>,
    date: ((input: z.infer<T["inputSchema"]>) => { input: string; timeZone: string } | undefined) | null,
    mutate: (
      input: z.infer<T["inputSchema"]>,
      context: MutationContext,
      now: Date,
    ) => Promise<
      | { status: "applied"; result: Output<T>; affected: string[]; beforeImages?: unknown[] }
      | ReturnType<typeof reject>
    >,
  ): Promise<Result<Output<T>, DiaryError>> {
    const parsed = tool.inputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, error: { code: "invalid_request", message: z.prettifyError(parsed.error) } };
    }
    const input = parsed.data as z.infer<T["inputSchema"]> & { idempotency_key: string };
    const now = deps.now();
    const run = () =>
      runOperation<Output<T> | DiaryError>(db, scope, {
        kind,
        idempotencyKey: input.idempotency_key,
        request: input,
        date: date?.(input),
        now,
        mutate: (context) => mutate(input, context, now),
      });
    // An entry that moved between the unlocked read and its row lock was locked under the wrong day.
    // The whole transaction rolls back (releasing the key) and runs again with the current dates.
    let outcome: Awaited<ReturnType<typeof run>> | undefined;
    for (let attempt = 1; outcome === undefined; attempt += 1) {
      try {
        outcome = await run();
      } catch (error) {
        if (!(error instanceof StaleDayLock) || attempt >= DAY_LOCK_ATTEMPTS) {
          throw error;
        }
      }
    }
    if (!outcome.ok) {
      return { ok: false, error: { ...outcome.error } };
    }
    return outcome.value.status === "rejected"
      ? { ok: false, error: outcome.value.result as DiaryError }
      : { ok: true, value: outcome.value.result as Output<T> };
  }

  const zoneOf = (input: { time_zone?: string | undefined }) => input.time_zone ?? deps.timeZone;

  return {
    logFoods: (raw: Input<typeof logFoodsTool>) =>
      execute(
        logFoodsTool,
        "log_foods",
        raw,
        (input) => ({ input: input.date, timeZone: zoneOf(input) }),
        async (input, { data, operationId, resolved }) => {
          const date = resolved ?? required("resolved date");
          await data.days.lock([date.date]);
          const target = { date: date.date, meal: input.meal, operationId, timeZone: date.time_zone };
          const loggable = await lockLoggable(
            data,
            input.items.map((item) => item.food_id),
          );
          const rows: EntryInput[] = [];
          const revisionChanged: boolean[] = [];
          for (const [index, item] of input.items.entries()) {
            const prepared = prepareItem(
              loggable.get(item.food_id),
              item.food_id,
              quantityFromItem(item),
              index,
            );
            if (!prepared.ok) {
              return reject(prepared.error);
            }
            rows.push(entryRow(prepared.value, target));
            // food_revision is the fingerprint search_foods returned; it differs only when the
            // basis or per-100 nutrients changed since.
            revisionChanged.push(
              item.food_revision !== undefined && item.food_revision !== prepared.value.fingerprint,
            );
          }
          const entries = await insertEntries(data, rows);
          return {
            status: "applied",
            affected: entries.map((entry) => entry.id),
            result: {
              operation_id: operationId,
              date: date.date,
              time_zone: date.time_zone,
              items: entries.map((entry, index) => ({
                ...presentEntry(entry),
                revision_changed: revisionChanged[index] ?? false,
              })),
              days: [await summariseDay(data, date.date)],
            },
          };
        },
      ),

    // Expands a saved meal into entries through the log_foods helpers, with current food data (SDD
    // 10.7). The ledger claims the key before the saved meal is read, so a retry after an edit or a
    // delete returns the stored result. The saved meal lock comes before the day lock.
    logSavedMeal: (raw: Input<typeof logSavedMealTool>) =>
      execute(
        logSavedMealTool,
        "log_saved_meal",
        raw,
        (input) => ({ input: input.date, timeZone: zoneOf(input) }),
        async (input, { data, operationId, resolved }) => {
          const date = resolved ?? required("resolved date");
          const savedMeal = await data.savedMeals.lock(input.saved_meal_id);
          const items = savedMeal ? await data.savedMeals.items([savedMeal.id]) : [];
          if (!savedMeal || savedMeal.deletedAt) {
            return reject({ code: "not_found", message: "No saved meal with this id." });
          }
          if (savedMeal.version !== input.version) {
            return reject({
              code: "version_conflict",
              message: "The saved meal changed since you read it. Read it again and check it with the user.",
              current_version: savedMeal.version,
            });
          }
          await data.days.lock([date.date]);
          const target = { date: date.date, meal: input.diary_meal, operationId, timeZone: date.time_zone };
          const loggable = await lockLoggable(
            data,
            items.map((item) => item.foodId),
          );
          const prepared: PreparedItem[] = [];
          for (const [index, item] of items.entries()) {
            const result = prepareItem(
              loggable.get(item.foodId),
              item.foodId,
              savedItemQuantity(item),
              index,
            );
            if (!result.ok) {
              return reject({
                code: "saved_meal_item_unavailable",
                message: `The saved meal item at position ${index} (id ${item.id}) cannot be logged, so nothing was logged. Replace the item in the saved meal.`,
                item: index,
                item_id: item.id,
                food_id: item.foodId,
                reason: result.error.code,
              });
            }
            prepared.push(result.value);
          }
          const entries = await insertEntries(
            data,
            prepared.map((item) => entryRow(item, target)),
          );
          const changed = items.map((item, index) => item.foodRevision !== prepared[index]?.fingerprint);
          return {
            status: "applied",
            affected: entries.map((entry) => entry.id),
            result: {
              operation_id: operationId,
              date: date.date,
              time_zone: date.time_zone,
              items: entries.map((entry, index) => ({
                ...presentEntry(entry),
                revision_changed: changed[index] ?? false,
                saved_meal_item_id: items[index]?.id ?? required("a saved meal item"),
              })),
              days: [await summariseDay(data, date.date)],
              saved_meal_id: savedMeal.id,
              saved_meal_version: savedMeal.version,
              changed_items: items.flatMap((item, index) =>
                changed[index]
                  ? [{ position: item.position, saved_meal_item_id: item.id, food_id: item.foodId }]
                  : [],
              ),
            },
          };
        },
      ),

    quickAdd: (raw: Input<typeof quickAddTool>) =>
      execute(
        quickAddTool,
        "quick_add",
        raw,
        (input) => ({ input: input.date, timeZone: zoneOf(input) }),
        async (input, { data, operationId, resolved }) => {
          const date = resolved ?? required("resolved date");
          await data.days.lock([date.date]);
          const { values } = deriveNutrients({
            energy_kcal: input.energy_kcal,
            protein_g: input.protein_g ?? null,
            carbohydrate_g: input.carbohydrate_g ?? null,
            fat_g: input.fat_g ?? null,
          });
          const entries = await insertEntries(data, [
            {
              localDate: date.date,
              meal: input.meal,
              foodId: null,
              servingId: null,
              quantity: null,
              quantityUnit: null,
              amount: null,
              ...nutrientColumns(values),
              basisSnapshot: null,
              conversion: null,
              foodLabel: input.label,
              operationId,
              resolvedTimeZone: date.time_zone,
            },
          ]);
          return {
            status: "applied",
            affected: entries.map((entry) => entry.id),
            result: {
              operation_id: operationId,
              date: date.date,
              time_zone: date.time_zone,
              items: entries.map(presentEntry),
              days: [await summariseDay(data, date.date)],
            },
          };
        },
      ),

    updateEntry: (raw: Input<typeof updateEntryTool>) =>
      execute(
        updateEntryTool,
        "update_entry",
        raw,
        (input) => (input.date === undefined ? undefined : { input: input.date, timeZone: zoneOf(input) }),
        async (input, { data, operationId, resolved }) => {
          const [peek] = await data.entries.getMany([input.entry_id]);
          const lockedDays = await data.days.lock([
            ...(peek ? [peek.localDate] : []),
            ...(resolved ? [resolved.date] : []),
          ]);
          const [entry] = await data.entries.getMany([input.entry_id], { lock: true });
          assertDaysLocked(entry ? [entry] : [], lockedDays);
          if (!entry) {
            return reject({
              code: "not_found",
              message: "No diary entry with this id.",
              entry_id: input.entry_id,
            });
          }
          if (entry.version !== input.version) {
            return reject({
              code: "version_conflict",
              message: "The entry changed since you read it. Read it again.",
              current_version: entry.version,
            });
          }
          const patch: EntryPatch = {};
          if (input.meal) {
            patch.meal = input.meal;
          }
          if (resolved) {
            patch.localDate = resolved.date;
            patch.resolvedTimeZone = resolved.time_zone;
          }
          if (input.quantity) {
            if (!entry.foodId || !entry.basisSnapshot) {
              return reject({
                code: "not_rescalable",
                message: "A quick-add entry has no quantity to change.",
              });
            }
            // A live serving, or the serving the entry already names even if it was retired since.
            const servings = (await data.foods.referenceServings(entry.foodId)).filter(
              (serving) => serving.retiredAt === null || serving.id === entry.servingId,
            );
            const consumed = editConsumed(entry.basisSnapshot, servings.map(servingOf), input.quantity);
            if (!consumed.ok) {
              return reject({ ...consumed.error });
            }
            const serving = servings.find((candidate) => candidate.id === consumed.value.amount.serving_id);
            Object.assign(patch, {
              ...quantityColumns(input.quantity),
              amount: consumed.value.amount.amount,
              ...nutrientColumns(consumed.value.nutrients),
              conversion: {
                via: consumed.value.amount.via,
                grams_per_ml: consumed.value.amount.grams_per_ml,
              },
              // The entry keeps the name it was logged with while it keeps its serving.
              servingLabel:
                serving && serving.id === entry.servingId ? entry.servingLabel : (serving?.label ?? null),
            });
          }
          if (input.quick_add) {
            if (entry.foodId) {
              return reject({
                code: "not_quick_add",
                message:
                  "Only a quick-add entry has a label and values to change. Change the quantity instead.",
              });
            }
            const change = input.quick_add;
            Object.assign(patch, {
              ...(change.label !== undefined ? { foodLabel: change.label } : {}),
              ...(change.energy_kcal !== undefined
                ? {
                    energyKcal: change.energy_kcal,
                    energyKj: deriveNutrients({ energy_kcal: change.energy_kcal }).values.energy_kj,
                  }
                : {}),
              ...(change.protein_g !== undefined ? { proteinG: change.protein_g } : {}),
              ...(change.carbohydrate_g !== undefined ? { carbohydrateG: change.carbohydrate_g } : {}),
              ...(change.fat_g !== undefined ? { fatG: change.fat_g } : {}),
            });
          }
          const updated = await data.entries.update(entry.id, entry.version, patch);
          if (!updated.ok) {
            return reject({ ...updated.error, message: "The entry could not be updated." });
          }
          const dates = unique([entry.localDate, updated.value.localDate]);
          return {
            status: "applied",
            affected: [entry.id],
            beforeImages: [entry],
            result: {
              operation_id: operationId,
              date: updated.value.localDate,
              time_zone: updated.value.resolvedTimeZone,
              items: [presentEntry(updated.value)],
              days: await summariseDays(data, dates),
            },
          };
        },
      ),

    deleteEntries: (raw: Input<typeof deleteEntriesTool>) =>
      execute(deleteEntriesTool, "delete_entries", raw, null, async (input, { data, operationId }) => {
        const lockedDays = await data.days.lock(
          (await data.entries.getMany(input.entry_ids)).map((entry) => entry.localDate),
        );
        const entries = await data.entries.getMany(input.entry_ids, { lock: true });
        assertDaysLocked(entries, lockedDays);
        if (entries.length !== input.entry_ids.length) {
          const found = new Set(entries.map((entry) => entry.id));
          return reject({
            code: "not_found",
            message: "Some entries do not exist or are already deleted.",
            entry_ids: input.entry_ids.filter((id) => !found.has(id)),
          });
        }
        const changed = input.entry_ids.flatMap((entryId, index) => {
          const expected = input.versions?.[index];
          const entry = entries.find((candidate) => candidate.id === entryId);
          return expected !== undefined && entry && entry.version !== expected
            ? [{ entry_id: entryId, current_version: entry.version }]
            : [];
        });
        if (changed.length > 0) {
          return reject({
            code: "version_conflict",
            message: "Some entries changed since you read them. Read them again.",
            entries: changed,
          });
        }
        const deleted = await data.entries.softDelete(input.entry_ids);
        const dates = unique(entries.map((entry) => entry.localDate));
        return {
          status: "applied",
          affected: deleted.map((entry) => entry.id),
          beforeImages: entries,
          result: {
            operation_id: operationId,
            date: dates[0] ?? required("a deleted entry"),
            time_zone: deps.timeZone,
            items: deleted.map(presentEntry),
            days: await summariseDays(data, dates),
          },
        };
      }),

    // Copies the snapshots as they are (SDD 10.4); refreshing from current food data is separate.
    copyMeal: (raw: Input<typeof copyMealTool>) =>
      execute(
        copyMealTool,
        "copy_meal",
        raw,
        (input) => ({ input: input.to_date, timeZone: zoneOf(input) }),
        async (input, { data, operationId, resolved }, now) => {
          const to = resolved ?? required("resolved date");
          await data.days.lock([to.date]);
          const from = resolveDate(input.from_date, now, to.time_zone);
          if (!from.ok) {
            return reject({ ...from.error });
          }
          const source = (await data.entries.listForDates(from.value.date, from.value.date)).filter(
            (entry) => input.meal === undefined || entry.meal === input.meal,
          );
          const rows = source.map((entry) => ({
            ...pick(entry, COPIED_FIELDS),
            localDate: to.date,
            meal: input.to_meal ?? entry.meal,
            operationId,
            resolvedTimeZone: to.time_zone,
          }));
          // A copied entry references its food again, so it needs the insert's access check. The
          // refusal is the repository's own, so the whole copy writes nothing.
          const inserted = await data.entries.insert(rows);
          if (!inserted.ok) {
            return reject({
              ...inserted.error,
              message: "A copied entry refers to a food you can no longer use, so nothing was copied.",
            });
          }
          const entries = inserted.value;
          return {
            status: "applied",
            affected: entries.map((entry) => entry.id),
            result: {
              operation_id: operationId,
              date: to.date,
              time_zone: to.time_zone,
              items: entries.map(presentEntry),
              days: [await summariseDay(data, to.date)],
            },
          };
        },
      ),

    // Not undoable: the user sets the value again (SDD 13.2).
    setDay: (raw: Input<typeof setDayTool>) =>
      execute(
        setDayTool,
        "set_day",
        raw,
        (input) => ({ input: input.date, timeZone: zoneOf(input) }),
        async (input, { data, operationId, resolved }) => {
          const date = resolved ?? required("resolved date");
          await data.days.lock([date.date]);
          const patch: DayPatch = {};
          if (input.water_ml !== undefined) {
            patch.waterMl = input.water_ml;
          }
          if (input.exercise_kcal !== undefined) {
            patch.exerciseKcal = input.exercise_kcal;
          }
          if (input.notes !== undefined) {
            patch.notes = input.notes;
          }
          const record = await data.days.upsert(date.date, patch);
          return {
            status: "applied",
            affected: [],
            result: {
              operation_id: operationId,
              date: date.date,
              time_zone: date.time_zone,
              water_ml: record.waterMl,
              exercise_kcal: record.exerciseKcal,
              day: await summariseDay(data, date.date),
            },
          };
        },
      ),

    // Restores each affected entry to its before-image, or deletes it when the operation created it.
    // Every entry must still have the version the operation left, or nothing changes (undo_conflict).
    // An undo is itself an operation, so undoing it redoes the original.
    undo: (raw: Input<typeof undoTool>) =>
      execute(undoTool, "undo", raw, null, async (input, { data, operationId }, now) => {
        const target = await data.operations.get(input.operation_id);
        if (!target) {
          return reject({ code: "not_found", message: "No operation with this id." });
        }
        if (!UNDOABLE.has(target.kind) || target.status !== "applied") {
          return reject({ code: "not_undoable", message: `A ${target.kind} operation cannot be undone.` });
        }
        if (target.undoneBy) {
          return reject({
            code: "already_undone",
            message: "This operation was already undone.",
            undone_by: target.undoneBy,
          });
        }
        if (!(await data.operations.withinUndoWindow(target.id))) {
          return reject({ code: "undo_expired", message: "Undo is only possible within 7 days." });
        }
        const left = new Map(
          leftVersions.parse(target.result).items.map((item) => [item.entry_id, item.version]),
        );
        const images = new Map((target.beforeImages as Entry[]).map((image) => [image.id, image]));
        // The date the operation reported. For an operation that touched no entries (an empty copy) it
        // is the only date, and an undo reports it too, so the whole undo chain keeps it.
        const targetDate = reportedDate.safeParse(target.result).data?.date ?? target.resolvedDate;
        const peek = await data.entries.getMany(target.affected, { includeDeleted: true });
        const lockedDays = await data.days.lock([
          ...(targetDate ? [targetDate] : []),
          ...peek.map((entry) => entry.localDate),
          ...[...images.values()].map((image) => image.localDate),
        ]);
        const current = await data.entries.getMany(target.affected, { includeDeleted: true, lock: true });
        assertDaysLocked(current, lockedDays);
        const changed = target.affected.filter(
          (id) => current.find((entry) => entry.id === id)?.version !== left.get(id),
        );
        if (changed.length > 0) {
          return reject({
            code: "undo_conflict",
            message: "Some entries changed after this operation, so nothing was undone.",
            entry_ids: changed,
          });
        }
        // An entry that comes back live references its food again, so it needs the same access check
        // as an insert, before anything changes.
        const referenced = current.flatMap((entry) => {
          const image = images.get(entry.id);
          return image && !image.deletedAt && entry.foodId ? [entry.foodId] : [];
        });
        const accessible = await data.foods.lockAccessible([...new Set(referenced)]);
        const lost = [...new Set(referenced)].filter((id) => !accessible.has(id));
        if (lost.length > 0) {
          return reject({
            code: "food_not_found",
            message: "An entry would refer to a food you can no longer use, so nothing was undone.",
            food_ids: lost,
          });
        }
        const restored: Entry[] = [];
        for (const entry of current) {
          const image = images.get(entry.id);
          const patch: EntryPatch = image
            ? {
                ...pick(image, RESTORED_FIELDS),
                deletedAt: image.deletedAt ? new Date(image.deletedAt) : null,
              }
            : { deletedAt: now };
          const updated = await data.entries.update(entry.id, entry.version, patch, { includeDeleted: true });
          if (!updated.ok) {
            throw new Error("A locked entry changed during undo");
          }
          restored.push(updated.value);
        }
        if (!(await data.operations.markUndone(target.id, operationId))) {
          throw new Error("The operation was undone concurrently");
        }
        // An operation that touched no entries (copying an empty meal) reports the day it targeted.
        const dates = unique([...current, ...restored].map((entry) => entry.localDate));
        if (dates.length === 0 && targetDate) {
          dates.push(targetDate);
        }
        return {
          status: "applied",
          affected: restored.map((entry) => entry.id),
          beforeImages: current,
          result: {
            operation_id: operationId,
            date: dates[0] ?? required("an affected entry"),
            time_zone: deps.timeZone,
            items: restored.map(presentEntry),
            days: await summariseDays(data, dates),
            undone_operation_id: target.id,
          },
        };
      }),
  };
}

export type DiaryService = ReturnType<typeof diaryService>;

async function summariseDays(data: DataAccess, dates: readonly string[]) {
  const days = [];
  for (const date of dates) {
    days.push(await summariseDay(data, date));
  }
  return days;
}

function unique(dates: readonly string[]): string[] {
  return [...new Set(dates)].sort();
}

function pick<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.map((key) => [key, source[key]])) as Pick<T, K>;
}

function required(what: string): never {
  throw new Error(`Missing ${what}`);
}
