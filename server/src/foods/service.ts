import { randomUUID } from "node:crypto";
import {
  type Basis,
  checkNutrients,
  createFood as createFoodTool,
  type DeclaredNutrients,
  type deleteCustomFood,
  deriveNutrients,
  editCustomFood,
  mcpSchemas,
  NUTRIENT_KEYS,
  type NutrientKey,
  type NutrientMeta,
  type Nutrients,
  normaliseSearchText,
  type Quantity,
  type RankSignals,
  type Result,
  rankCandidates,
  resolveAmount,
  roundNutrients,
  searchFoods as searchFoodsTool,
} from "@macros/shared";
import { z } from "zod";
import { lockProfile } from "../auth/epoch.ts";
import { foodFingerprint } from "../diary/fingerprint.ts";
import { nutrientColumns, nutrientsOf, quantityOf, servingOf } from "../diary/present.ts";
import { runOperation } from "../ledger/run.ts";
import type { Entry, FoodHistory } from "../repository/diary.ts";
import type { Food, FoodServing, ServingInput } from "../repository/foods.ts";
import { SEARCH_QUERY_MAX } from "../repository/foods.ts";
import { type DataAccess, dataFor, type Executor, type UserScope } from "../repository/index.ts";
import { savedItemQuantity } from "../saved-meals/present.ts";
import type { BarcodeLookup } from "./barcode-lookup.ts";
import { headMatch, matchFlags, type QueryTerms, queryTerms } from "./match.ts";

export interface FoodServiceDeps {
  db: Executor;
  scope: UserScope;
  now: () => Date;
  // The Open Food Facts lookup on a barcode miss; undefined when disabled.
  barcodeLookup?: BarcodeLookup;
}

export type FoodError = { code: string; message: string } & Record<string, unknown>;
export type FoodOutput = z.infer<typeof searchFoodsTool.outputSchema>["foods"][number];
export type SearchOutput = z.infer<typeof searchFoodsTool.outputSchema>;
export type CreateFoodOutput = z.infer<typeof createFoodTool.outputSchema>;
export type CustomFoodDetail = z.infer<typeof editCustomFood.outputSchema>;
type DeletedFood = z.infer<typeof deleteCustomFood.outputSchema>;

// The contract's read shapes (web/src/api/diary-contract.ts).
export interface RecentFood {
  food: FoodOutput;
  last_quantity: Quantity;
  last_logged_at: string;
}
export type FrequentFood = RecentFood & { times_logged: number };
// One food often logged in the same meal as another, with its quantity from the newest shared meal.
export interface PairedFood {
  food: FoodOutput;
  last_quantity: Quantity;
  times_paired: number;
}
export const PAIRINGS_LIMIT = 5;
const pairingsInput = z.object({ food_id: z.uuid(), date: mcpSchemas.isoDate, meal: mcpSchemas.meal });

// Trigram candidates fetched before re-ranking; the result is cut to the request's limit after.
export const SEARCH_CANDIDATES = 50;
export const COFID_CANDIDATES = 50;
export const LOGGED_CANDIDATES = 200;
export const SEARCH_DEFAULT_LIMIT = 10;
export const LIST_LIMIT_MAX = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

const invalid = (message: string): { ok: false; error: FoodError } => ({
  ok: false,
  error: { code: "invalid_request", message },
});

const notFound = (): { ok: false; error: FoodError } => ({
  ok: false,
  error: { code: "not_found", message: "You have no food with this id." },
});

export function foodService(deps: FoodServiceDeps) {
  const { db, scope } = deps;
  const data = dataFor(db, scope);

  // Each food with its live servings and whether the user ever logged it.
  async function present(foods: readonly Food[], history: Map<string, FoodHistory>): Promise<FoodOutput[]> {
    const servings = await data.foods.liveServings(foods.map((food) => food.id));
    return foods.map((food) => presentFood(food, servings.get(food.id) ?? [], history.has(food.id)));
  }

  // A local miss asks Open Food Facts once, then reads again through the same visibility rules, so
  // a stored product that is out of scope stays hidden like any other.
  async function findBarcode(barcode: string): Promise<Food[]> {
    const local = await data.foods.findByBarcode(barcode);
    if (local.length > 0 || !deps.barcodeLookup) {
      return local;
    }
    const outcome = await deps.barcodeLookup.lookup(scope.userId, barcode);
    return outcome === "stored" ? data.foods.findByBarcode(barcode) : local;
  }

  // Trigram candidates, CoFID candidates, and the foods the user logged that the query names by their
  // main word, without repeats.
  async function textCandidates(
    query: string,
    terms: QueryTerms,
  ): Promise<Array<Food & { similarity: number }>> {
    // In sequence: the executor may be a transaction on one connection.
    const closest = await data.foods.search(query, SEARCH_CANDIDATES);
    const cofid = await data.foods.searchCofid(query, COFID_CANDIDATES);
    const logged = await data.history.searchable(query, LOGGED_CANDIDATES);
    const seen = new Set<string>();
    return [...closest, ...cofid, ...logged.filter((food) => headMatch(terms, food))].filter((food) => {
      if (seen.has(food.id)) {
        return false;
      }
      seen.add(food.id);
      return true;
    });
  }

  return {
    // Text or barcode search (SDD 11.6): visibility and scope in the repository, trigram candidates,
    // then the tiered re-ranker with the user's history.
    async search(raw: z.input<typeof searchFoodsTool.inputSchema>): Promise<Result<SearchOutput, FoodError>> {
      const parsed = searchFoodsTool.inputSchema.safeParse(raw);
      if (!parsed.success) {
        return invalid(z.prettifyError(parsed.error));
      }
      const { query, barcode, limit = SEARCH_DEFAULT_LIMIT } = parsed.data;
      if (query !== undefined && normaliseSearchText(query).length > SEARCH_QUERY_MAX) {
        return invalid(`The query is longer than ${SEARCH_QUERY_MAX} characters.`);
      }
      const terms = queryTerms(query ?? "");
      const candidates: Array<Food & { similarity: number }> =
        barcode !== undefined
          ? (await findBarcode(barcode)).map((food) => ({ ...food, similarity: 1 }))
          : await textCandidates(query ?? "", terms);
      const history = await data.history.forFoods(candidates.map((food) => food.id));
      const now = deps.now();
      const scored = candidates.map((food) => ({
        food,
        relevance: {
          exact_barcode: barcode !== undefined,
          similarity: food.similarity,
          ...(barcode !== undefined
            ? {
                brand_match: false,
                variant_match: false,
                pack_size_match: false,
                generic_match: false,
                head_match: false,
              }
            : matchFlags(terms, food)),
        },
        signals: signalsFor(food, history.get(food.id), now),
      }));
      // CoFID's generic foods help only when the query names no brand or pack size.
      const generic =
        barcode === undefined &&
        terms.packSizes.length === 0 &&
        !scored.some((candidate) => candidate.relevance.brand_match);
      const ranked = rankCandidates(scored, { generic }).slice(0, limit);
      return {
        ok: true,
        value: {
          foods: await present(
            ranked.map((entry) => entry.candidate.food),
            history,
          ),
        },
      };
    },

    async recent(limit: number): Promise<Result<{ foods: RecentFood[] }, FoodError>> {
      if (!validListLimit(limit)) {
        return invalid(`limit must be an integer from 1 to ${LIST_LIMIT_MAX}.`);
      }
      return { ok: true, value: { foods: await withLastQuantity(await data.history.recent(limit)) } };
    },

    async frequent(limit: number): Promise<Result<{ foods: FrequentFood[] }, FoodError>> {
      if (!validListLimit(limit)) {
        return invalid(`limit must be an integer from 1 to ${LIST_LIMIT_MAX}.`);
      }
      const history = await data.history.frequent(limit);
      const foods = await withLastQuantity(history);
      const counts = new Map(history.map((row) => [row.food_id, row.times_logged]));
      return {
        ok: true,
        value: { foods: foods.map((row) => ({ ...row, times_logged: counts.get(row.food.food_id) ?? 0 })) },
      };
    },

    // The foods often eaten with food_id, for the food sheet's "Often eaten with". `slots` is how
    // many meals in the window had food_id, so a client can say "6 of your last 8 times".
    async pairings(raw: {
      food_id: unknown;
      date: unknown;
      meal: unknown;
    }): Promise<Result<{ slots: number; foods: PairedFood[] }, FoodError>> {
      const parsed = pairingsInput.safeParse(raw);
      if (!parsed.success) {
        return invalid(z.prettifyError(parsed.error));
      }
      const { food_id, date, meal } = parsed.data;
      const { slots, pairs } = await data.history.pairedWith(food_id, date, meal, PAIRINGS_LIMIT);
      const foods = new Map(
        (await data.foods.findMany(pairs.map((row) => row.food_id))).map((food) => [food.id, food]),
      );
      const entries = new Map(
        (await data.entries.getMany(pairs.map((row) => row.last_entry_id))).map((entry) => [entry.id, entry]),
      );
      const visible = pairs.filter((row) => foods.has(row.food_id) && entries.has(row.last_entry_id));
      const presented = await present(
        visible.map((row) => foods.get(row.food_id) as Food),
        await data.history.forFoods(visible.map((row) => row.food_id)),
      );
      const paired = visible.flatMap((row, index) => {
        const entry = entries.get(row.last_entry_id);
        const food = presented[index];
        const quantity = entry && food ? pairedQuantity(entry, food) : null;
        return food && quantity ? [{ food, last_quantity: quantity, times_paired: row.shared }] : [];
      });
      return { ok: true, value: { slots, foods: paired } };
    },

    async mine(): Promise<Result<{ foods: FoodOutput[] }, FoodError>> {
      const foods = await data.foods.mine();
      return {
        ok: true,
        value: { foods: await present(foods, await data.history.forFoods(foods.map((f) => f.id))) },
      };
    },

    // A private custom food from label values (SDD 13.4). Values per serving become per 100 g or
    // per 100 ml through the serving size, and the serving is kept. Warnings are advisory; the values
    // are stored as given.
    async createFood(
      raw: z.input<typeof createFoodTool.inputSchema>,
      options: { sourceUrl?: string } = {},
    ): Promise<Result<CreateFoodOutput, FoodError>> {
      const parsed = createFoodTool.inputSchema.safeParse(raw);
      if (!parsed.success) {
        return invalid(z.prettifyError(parsed.error));
      }
      const input = parsed.data;
      const outcome = await runOperation<CreateFoodOutput>(db, scope, {
        kind: "create_food",
        idempotencyKey: input.idempotency_key,
        request: input,
        now: deps.now(),
        mutate: async ({ data: tx, operationId }) => {
          const { basis, factor } = perHundred(input);
          const declared: DeclaredNutrients = {};
          for (const [key, value] of Object.entries(input.nutrients) as Array<
            [keyof DeclaredNutrients, number]
          >) {
            declared[key] = value * factor;
          }
          const { values, derived, warnings } = deriveNutrients(declared);
          const servings: ServingInput[] = [
            ...(input.serving ? [input.serving] : []),
            ...(input.servings ?? []),
          ].map((serving) => ({ ...servingColumns(serving), id: randomUUID() }));
          const labelServing = input.values_per === "serving" ? servings[0]?.id : null;
          const created = await tx.foods.createCustom(
            {
              name: input.name,
              brand: input.brand ?? null,
              barcode: input.barcode ?? null,
              basis,
              ...nutrientColumns(values),
              nutrientMeta: typedFor(metaFor(values, derived, input.values_per), labelServing ?? null),
              sourceUrl: options.sourceUrl ?? null,
            },
            servings,
          );
          return {
            status: "applied",
            affected: [],
            result: {
              operation_id: operationId,
              food: presentFood(created.food, created.servings, false),
              warnings: [...warnings, ...checkNutrients(values)],
            },
          };
        },
      });
      if (!outcome.ok) {
        return { ok: false, error: { ...outcome.error } };
      }
      return { ok: true, value: outcome.value.result };
    },

    async getCustom(id: string): Promise<Result<CustomFoodDetail, FoodError>> {
      if (!mcpSchemas.id.safeParse(id).success) {
        return notFound();
      }
      // One snapshot, so the values and the servings agree.
      return db.transaction(
        async (executor) => {
          const from = dataFor(executor, scope);
          const food = await from.foods.findCustom(id);
          return food ? { ok: true, value: await customDetail(from, food) } : notFound();
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },

    // Entries already logged keep their label and values: they hold a snapshot. Saved meals read the
    // food as it is now. There is no idempotency key: a client does not send an edit again by itself.
    async editCustom(id: string, raw: unknown): Promise<Result<CustomFoodDetail, FoodError>> {
      const parsed = editCustomFood.inputSchema.safeParse(raw);
      if (!parsed.success) {
        return invalid(z.prettifyError(parsed.error));
      }
      const { name, brand, barcode, servings, nutrients, values_per_serving } = parsed.data;
      return changeCustom(id, async (tx, food) => {
        const { nutrientMeta: changedMeta, ...columns } = nutrients
          ? changedNutrients(food, nutrients, typeof values_per_serving === "number")
          : { nutrientMeta: food.nutrientMeta };
        let nutrientMeta = nutrients ? typedFor(changedMeta, null) : changedMeta;
        if (servings) {
          const live = (await tx.foods.liveServings([food.id])).get(food.id) ?? [];
          const known = new Map(live.map((serving) => [serving.id, serving]));
          if (servings.some((serving) => serving.serving_id && !known.has(serving.serving_id))) {
            return {
              ok: false,
              error: {
                code: "serving_not_found",
                message:
                  "A serving_id names a serving that this food does not have now. Read the food again.",
              },
            };
          }
          const items = await tx.savedMeals.itemsUsing(food.id);
          if (items.some((item) => breaksItem(food.basis, live, servings, savedItemQuantity(item)))) {
            return {
              ok: false,
              error: {
                code: "serving_in_use",
                message: "A saved meal needs a serving as it is now. Change that saved meal first.",
              },
            };
          }
          const ids = await editServings(tx, food, live, servings);
          // The serving the values were typed for: the one named now, or the last one under its new id.
          const typed = food.nutrientMeta.energy_kcal?.serving_id;
          const position = nutrients
            ? (values_per_serving ?? -1)
            : servings.findIndex((serving) => serving.serving_id === typed);
          if (nutrients || typed) {
            nutrientMeta = typedFor(nutrientMeta, ids[position] ?? null);
          }
        }
        const updated = await tx.foods.updateCustom(food, {
          ...(name !== undefined ? { name } : {}),
          ...(brand !== undefined ? { brand } : {}),
          ...(barcode !== undefined ? { barcode } : {}),
          ...columns,
          nutrientMeta,
        });
        return { ok: true, value: await customDetail(tx, updated) };
      });
    },

    async deleteCustom(id: string): Promise<Result<DeletedFood, FoodError>> {
      return changeCustom(id, async (tx, food) => {
        await tx.foods.updateCustom(food, { retiredAt: deps.now() });
        return { ok: true, value: { food_id: food.id, deleted: true } };
      });
    },
  };

  async function customDetail(from: DataAccess, food: Food): Promise<CustomFoodDetail> {
    const live = (await from.foods.liveServings([food.id])).get(food.id) ?? [];
    const history = await from.history.forFoods([food.id]);
    return {
      food: presentFood(food, live, history.has(food.id)),
      per_100: nutrientsOf(food),
      saved_meals: await from.savedMeals.countUsing(food.id),
      values_per_serving_id: live.find((serving) => serving.id === typedServing(food, live))?.id ?? null,
    };
  }

  // Runs `change` on the user's own food with it and the saved meals that use it locked. Saved meal
  // creates and edits take the profile lock too, so no saved meal starts to use the food meanwhile.
  async function changeCustom<T>(
    id: string,
    change: (tx: DataAccess, food: Food) => Promise<Result<T, FoodError>>,
  ): Promise<Result<T, FoodError>> {
    if (!mcpSchemas.id.safeParse(id).success) {
      return notFound();
    }
    return db.transaction(async (executor) => {
      const tx = dataFor(executor, scope);
      await lockProfile(executor, scope.userId);
      await tx.savedMeals.lockUsing(id);
      const food = await tx.foods.findCustom(id, { lock: true });
      return food ? change(tx, food) : notFound();
    });
  }

  async function withLastQuantity(history: readonly FoodHistory[]): Promise<RecentFood[]> {
    const foods = new Map(
      (await data.foods.findMany(history.map((row) => row.food_id))).map((food) => [food.id, food]),
    );
    const entries = new Map(
      (await data.entries.getMany(history.map((row) => row.last_entry_id))).map((entry) => [entry.id, entry]),
    );
    const visible = history.filter((row) => foods.has(row.food_id) && entries.has(row.last_entry_id));
    const presented = await present(
      visible.map((row) => foods.get(row.food_id) as Food),
      new Map(visible.map((row) => [row.food_id, row])),
    );
    return visible.flatMap((row, index) => {
      const entry = entries.get(row.last_entry_id);
      const quantity = entry ? quantityOf(entry) : null;
      const food = presented[index];
      return food && quantity
        ? [{ food, last_quantity: quantity, last_logged_at: row.last_logged_at.toISOString() }]
        : [];
    });
  }
}

export type FoodService = ReturnType<typeof foodService>;

// Distinguishing attributes for the model and the picker. Bounded to the schema's 10 notes.
// The entry's quantity, loggable against the food as it is now. One that no longer converts (its
// serving was retired, or the density went with another serving) falls back to the amount it stood
// for, so one stale suggestion cannot fail the whole log request.
function pairedQuantity(entry: Entry, food: FoodOutput): Quantity | null {
  const quantity = quantityOf(entry);
  if (!quantity) {
    return null;
  }
  const units = {
    basis: food.basis,
    servings: food.servings.map((row) => ({ id: row.serving_id, grams: row.grams, ml: row.ml })),
  };
  if (resolveAmount(units, quantity).ok) {
    return quantity;
  }
  if (entry.amount === null || entry.basisSnapshot?.basis !== food.basis) {
    return null;
  }
  const amount = Math.round(entry.amount * 10) / 10;
  const fallback: Quantity = food.basis === "mass" ? { grams: amount } : { millilitres: amount };
  return resolveAmount(units, fallback).ok ? fallback : null;
}

// Makes the food's live servings match the request. A new label changes the serving in place. A new
// size adds a serving and retires the old one, so an entry that names the old one still converts the
// way it did; saved meals move to the new one. Answers the id of each requested serving, in order.
async function editServings(
  tx: DataAccess,
  food: Food,
  live: readonly FoodServing[],
  requested: ReadonlyArray<{ serving_id?: string; label: string; grams?: number; ml?: number }>,
): Promise<string[]> {
  const ids = new Map<string, string>();
  const kept = new Map(
    requested.flatMap((serving) => (serving.serving_id ? [[serving.serving_id, serving]] : [])),
  );
  for (const serving of live) {
    const next = kept.get(serving.id);
    if (next && (next.grams ?? null) === serving.grams && (next.ml ?? null) === serving.ml) {
      if (next.label !== serving.label) {
        await tx.foods.renameServing(serving.id, next.label);
      }
      ids.set(serving.id, serving.id);
      continue;
    }
    const replacement = next
      ? await tx.foods.addServing(food.id, { ...servingColumns(next), createdAt: serving.createdAt })
      : null;
    if (replacement) {
      ids.set(serving.id, replacement.id);
    }
    await tx.savedMeals.replaceServing(
      serving.id,
      replacement ? { servingId: replacement.id } : amountOf(serving, live, food.basis),
    );
    await tx.foods.retireServing(serving.id);
  }
  const result: string[] = [];
  for (const serving of requested) {
    const known = serving.serving_id ? ids.get(serving.serving_id) : undefined;
    result.push(known ?? (await tx.foods.addServing(food.id, servingColumns(serving))).id);
  }
  return result;
}

// Whether a saved meal could log this quantity before an edit of the servings and cannot after it.
// Removing a serving can also remove the density that converts the others.
function breaksItem(
  basis: Basis,
  live: readonly FoodServing[],
  requested: ReadonlyArray<{ serving_id?: string; grams?: number; ml?: number }>,
  quantity: Quantity,
): boolean {
  const servings = requested.map((serving) => ({
    id: serving.serving_id ?? "",
    grams: serving.grams ?? null,
    ml: serving.ml ?? null,
  }));
  const removed = live.find(
    (serving) => serving.id === quantity.serving_id && !servings.some((next) => next.id === serving.id),
  );
  let next = quantity;
  if (removed && quantity.count !== undefined) {
    const one = amountOf(removed, live, basis);
    const amount = quantity.count * one.amount;
    next = one.unit === "g" ? { grams: amount } : { millilitres: amount };
  }
  const after = resolveAmount({ basis, servings }, next);
  // An amount above the limit cannot be stored, whether or not the item could be logged before.
  return (
    !after.ok &&
    (after.error.code === "above_limit" ||
      resolveAmount({ basis, servings: live.map(servingOf) }, quantity).ok)
  );
}

// What one serving stands for: in the food's own unit when it converts, else in the unit it has.
function amountOf(
  serving: FoodServing,
  live: readonly FoodServing[],
  basis: Basis,
): { amount: number; unit: "g" | "ml" } {
  const one = resolveAmount({ basis, servings: live.map(servingOf) }, { serving_id: serving.id, count: 1 });
  if (one.ok) {
    return { amount: one.value.amount, unit: basis === "mass" ? "g" : "ml" };
  }
  return serving.grams === null
    ? { amount: serving.ml ?? 0, unit: "ml" }
    : { amount: serving.grams, unit: "g" };
}

const servingColumns = (serving: { label: string; grams?: number; ml?: number }): ServingInput => ({
  label: serving.label,
  amount: 1,
  unit: "item",
  grams: serving.grams ?? null,
  ml: serving.ml ?? null,
});

export function presentFood(food: Food, servings: readonly FoodServing[], loggedBefore: boolean): FoodOutput {
  const per100 = nutrientsOf(food);
  const notes: string[] = [];
  if (food.preparation === "prepared") {
    notes.push("Nutrition is for the prepared food");
  }
  if (food.kind === "custom") {
    notes.push("Your custom food");
  }
  const unknown = NUTRIENT_KEYS.filter((key) => per100[key] === null).length;
  if (unknown > 0) {
    notes.push(`${unknown} of ${NUTRIENT_KEYS.length} nutrients unknown`);
  }
  const derived = NUTRIENT_KEYS.filter((key) => food.nutrientMeta[key]?.qualifier === "derived");
  if (derived.length > 0) {
    notes.push(`Derived: ${derived.join(", ")}`.slice(0, 100));
  }
  return {
    food_id: food.id,
    name: food.name,
    brand: food.brand,
    barcode: food.barcode,
    basis: food.basis,
    per_100: roundNutrients(per100),
    servings: servings.map((serving) => ({
      serving_id: serving.id,
      label: serving.label,
      grams: serving.grams,
      ml: serving.ml,
    })),
    source: food.source,
    source_revision: food.sourceRevision,
    food_revision: foodFingerprint({ basis: food.basis, per_100: per100 }),
    preparation: food.preparation,
    quality_notes: notes.slice(0, 10),
    logged_before: loggedBefore,
  };
}

function signalsFor(
  food: Food & { similarity: number },
  history: FoodHistory | undefined,
  now: Date,
): RankSignals {
  const per100 = nutrientsOf(food);
  return {
    times_logged: history?.times_logged ?? 0,
    days_since_logged: history
      ? Math.max(0, (now.getTime() - history.last_logged_at.getTime()) / DAY_MS)
      : null,
    own_custom: food.kind === "custom",
    // Synced foods are in scope only when tagged for the UK or Ireland (SDD 11.1).
    uk_ie: food.kind === "synced" && food.inScope,
    completeness: NUTRIENT_KEYS.filter((key) => per100[key] !== null).length / NUTRIENT_KEYS.length,
    cofid: food.source === "cofid",
  };
}

function perHundred(input: z.infer<typeof createFoodTool.inputSchema>): { basis: Basis; factor: number } {
  if (input.values_per === "100g") {
    return { basis: "mass", factor: 1 };
  }
  if (input.values_per === "100ml") {
    return { basis: "volume", factor: 1 };
  }
  // The schema requires the serving, with grams or ml.
  const grams = input.serving?.grams;
  const ml = input.serving?.ml;
  return grams !== undefined
    ? { basis: "mass", factor: 100 / grams }
    : { basis: "volume", factor: 100 / (ml ?? 100) };
}

// Where each stored value came from: the declared label field and its unit. A derived value names the
// field it was derived from (kJ from kcal, or the reverse; salt from sodium in mg).
const DERIVED_FROM: Partial<Record<NutrientKey, string>> = {
  energy_kcal: "energy_kj",
  energy_kj: "energy_kcal",
  salt_g: "sodium_mg",
};
const DECLARED_UNIT: Record<string, string> = { energy_kcal: "kcal", energy_kj: "kJ", sodium_mg: "mg" };

// Records the serving the values were typed for on the energy, which every custom food has.
function typedFor(meta: Food["nutrientMeta"], servingId: string | null): Food["nutrientMeta"] {
  return meta.energy_kcal ? { ...meta, energy_kcal: { ...meta.energy_kcal, serving_id: servingId } } : meta;
}

// A food from before serving_id was recorded says only "per serving", which names a sole serving.
function typedServing(food: Food, live: readonly FoodServing[]): string | null {
  const energy = food.nutrientMeta.energy_kcal;
  if (energy?.serving_id !== undefined) {
    return energy.serving_id;
  }
  return energy?.source_field.endsWith("(label per serving)") && live.length === 1
    ? (live[0]?.id ?? null)
    : null;
}

function metaFor(
  values: Nutrients,
  derived: readonly NutrientKey[],
  valuesPer: string,
): Partial<Record<NutrientKey, NutrientMeta>> {
  const meta: Partial<Record<NutrientKey, NutrientMeta>> = {};
  for (const key of NUTRIENT_KEYS) {
    if (values[key] !== null) {
      const isDerived = derived.includes(key);
      const field = (isDerived ? DERIVED_FROM[key] : undefined) ?? key;
      meta[key] = {
        source_field: `${field} (label per ${valuesPer})`,
        original_unit: DECLARED_UNIT[field] ?? "g",
        qualifier: isDerived ? "derived" : null,
        preparation: "as_sold",
      };
    }
  }
  return meta;
}

// The nutrient columns after a change. A value that was not sent keeps its amount and its metadata.
function changedNutrients(
  food: Food,
  changes: NonNullable<z.infer<typeof editCustomFood.inputSchema>["nutrients"]>,
  perServing: boolean,
) {
  const { values, derived } = deriveNutrients(changes);
  const changed = NUTRIENT_KEYS.filter(
    (key) => key in changes || (key === "energy_kj" && changes.energy_kcal !== undefined),
  );
  const pick = <T>(from: Partial<Record<NutrientKey, T>>) =>
    Object.fromEntries(changed.map((key) => [key, from[key]]));
  const per = perServing ? "serving" : food.basis === "mass" ? "100g" : "100ml";
  return {
    ...nutrientColumns({ ...nutrientsOf(food), ...pick(values) }),
    nutrientMeta: { ...food.nutrientMeta, ...pick(metaFor(values, derived, per)) },
  };
}

function validListLimit(limit: number): boolean {
  return Number.isInteger(limit) && limit >= 1 && limit <= LIST_LIMIT_MAX;
}
