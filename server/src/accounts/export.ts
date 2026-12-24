import { asc, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import {
  appTokens,
  auditEvents,
  dayRecords,
  diaryEntries,
  foodServings,
  foods,
  goals,
  healthDayMetrics,
  healthTokens,
  oauthGrants,
  passkey,
  savedMealItems,
  savedMeals,
  supplementDoses,
  supplements,
  userProfiles,
} from "../db/schema.ts";

type Executor = Pick<Db, "select">;
type Row = Record<string, unknown>;

// One section per kind of data the user owns; both formats pick new sections up without other
// changes. Every query filters on the user, and no section carries key material or tokens.
export const EXPORT_SECTIONS: Record<string, (db: Executor, userId: string) => Promise<Row[]>> = {
  profile: (db, userId) =>
    db
      .select({
        user_id: userProfiles.userId,
        display_name: userProfiles.displayName,
        time_zone: userProfiles.timeZone,
        role: userProfiles.role,
        created_at: userProfiles.createdAt,
      })
      .from(userProfiles)
      .where(eq(userProfiles.userId, userId)),
  // No key material: credential ids and public keys stay out of the file.
  passkeys: (db, userId) =>
    db
      .select({
        id: passkey.id,
        name: passkey.name,
        device_type: passkey.deviceType,
        aaguid: passkey.aaguid,
        created_at: passkey.createdAt,
      })
      .from(passkey)
      .where(eq(passkey.userId, userId)),
  connected_apps: (db, userId) =>
    db
      .select({
        id: oauthGrants.id,
        client_id: oauthGrants.clientId,
        scopes: oauthGrants.scopes,
        created_at: oauthGrants.createdAt,
        revoked_at: oauthGrants.revokedAt,
      })
      .from(oauthGrants)
      .where(eq(oauthGrants.userId, userId)),
  // Every entry, deleted ones included, with the snapshot it was computed from.
  diary_entries: (db, userId) =>
    db
      .select({
        id: diaryEntries.id,
        local_date: diaryEntries.localDate,
        meal: diaryEntries.meal,
        food_id: diaryEntries.foodId,
        serving_id: diaryEntries.servingId,
        quantity: diaryEntries.quantity,
        quantity_unit: diaryEntries.quantityUnit,
        amount: diaryEntries.amount,
        energy_kcal: diaryEntries.energyKcal,
        energy_kj: diaryEntries.energyKj,
        fat_g: diaryEntries.fatG,
        saturates_g: diaryEntries.saturatesG,
        carbohydrate_g: diaryEntries.carbohydrateG,
        sugars_g: diaryEntries.sugarsG,
        fibre_g: diaryEntries.fibreG,
        protein_g: diaryEntries.proteinG,
        salt_g: diaryEntries.saltG,
        basis_snapshot: diaryEntries.basisSnapshot,
        conversion: diaryEntries.conversion,
        food_label: diaryEntries.foodLabel,
        serving_label: diaryEntries.servingLabel,
        source_revision: diaryEntries.sourceRevision,
        normaliser_version: diaryEntries.normaliserVersion,
        client: diaryEntries.client,
        operation_id: diaryEntries.operationId,
        version: diaryEntries.version,
        deleted_at: diaryEntries.deletedAt,
        recorded_at: diaryEntries.recordedAt,
        resolved_time_zone: diaryEntries.resolvedTimeZone,
        created_at: diaryEntries.createdAt,
      })
      .from(diaryEntries)
      .where(eq(diaryEntries.userId, userId))
      .orderBy(asc(diaryEntries.localDate), asc(diaryEntries.recordedAt), asc(diaryEntries.id)),
  day_records: (db, userId) =>
    db
      .select({
        id: dayRecords.localDate,
        local_date: dayRecords.localDate,
        water_ml: dayRecords.waterMl,
        exercise_kcal: dayRecords.exerciseKcal,
        notes: dayRecords.notes,
        completed_at: dayRecords.completedAt,
        edited_after_completion: dayRecords.editedAfterCompletion,
        health_claimed_at: dayRecords.healthClaimedAt,
        health_totals: dayRecords.healthTotals,
        health_at: dayRecords.healthAt,
        created_at: dayRecords.createdAt,
      })
      .from(dayRecords)
      .where(eq(dayRecords.userId, userId))
      .orderBy(asc(dayRecords.localDate)),
  // Revoked tokens too. Never the token or its digest.
  health_tokens: (db, userId) =>
    db
      .select({
        id: healthTokens.id,
        label: healthTokens.label,
        start_date: healthTokens.startDate,
        created_at: healthTokens.createdAt,
        last_used_at: healthTokens.lastUsedAt,
        revoked_at: healthTokens.revokedAt,
      })
      .from(healthTokens)
      .where(eq(healthTokens.userId, userId))
      .orderBy(asc(healthTokens.createdAt), asc(healthTokens.id)),
  // Linked iPhones, revoked ones too. Never the token or its digest.
  app_tokens: (db, userId) =>
    db
      .select({
        id: appTokens.id,
        device_name: appTokens.deviceName,
        created_at: appTokens.createdAt,
        last_used_at: appTokens.lastUsedAt,
        revoked_at: appTokens.revokedAt,
      })
      .from(appTokens)
      .where(eq(appTokens.userId, userId))
      .orderBy(asc(appTokens.createdAt), asc(appTokens.id)),
  // The activity the iPhone app read from Apple Health.
  health_day_metrics: (db, userId) =>
    db
      .select({
        id: healthDayMetrics.localDate,
        local_date: healthDayMetrics.localDate,
        active_kcal: healthDayMetrics.activeKcal,
        basal_kcal: healthDayMetrics.basalKcal,
        steps: healthDayMetrics.steps,
        weight_kg: healthDayMetrics.weightKg,
        updated_at: healthDayMetrics.updatedAt,
      })
      .from(healthDayMetrics)
      .where(eq(healthDayMetrics.userId, userId))
      .orderBy(asc(healthDayMetrics.localDate)),
  goals: (db, userId) =>
    db
      .select({
        id: goals.effectiveFrom,
        effective_from: goals.effectiveFrom,
        energy_kcal: goals.energyKcal,
        protein_g: goals.proteinG,
        carbohydrate_g: goals.carbohydrateG,
        fat_g: goals.fatG,
        created_at: goals.createdAt,
      })
      .from(goals)
      .where(eq(goals.userId, userId))
      .orderBy(asc(goals.effectiveFrom)),
  custom_foods: (db, userId) =>
    db
      .select({
        id: foods.id,
        name: foods.name,
        brand: foods.brand,
        barcode: foods.barcode,
        basis: foods.basis,
        energy_kcal: foods.energyKcal,
        energy_kj: foods.energyKj,
        fat_g: foods.fatG,
        saturates_g: foods.saturatesG,
        carbohydrate_g: foods.carbohydrateG,
        sugars_g: foods.sugarsG,
        fibre_g: foods.fibreG,
        protein_g: foods.proteinG,
        salt_g: foods.saltG,
        nutrient_meta: foods.nutrientMeta,
        preparation: foods.preparation,
        retired_at: foods.retiredAt,
        created_at: foods.createdAt,
      })
      .from(foods)
      .where(eq(foods.ownerUserId, userId))
      .orderBy(asc(foods.name), asc(foods.id)),
  custom_food_servings: (db, userId) =>
    db
      .select({
        id: foodServings.id,
        food_id: foodServings.foodId,
        label: foodServings.label,
        amount: foodServings.amount,
        unit: foodServings.unit,
        grams: foodServings.grams,
        ml: foodServings.ml,
        retired_at: foodServings.retiredAt,
        created_at: foodServings.createdAt,
      })
      .from(foodServings)
      .innerJoin(foods, eq(foods.id, foodServings.foodId))
      .where(eq(foods.ownerUserId, userId))
      .orderBy(asc(foodServings.foodId), asc(foodServings.createdAt), asc(foodServings.id)),
  // Deleted saved meals too, with deleted_at. Items have no user_id: they come through the owned parent.
  saved_meals: (db, userId) =>
    db
      .select({
        id: savedMeals.id,
        name: savedMeals.name,
        version: savedMeals.version,
        deleted_at: savedMeals.deletedAt,
        created_at: savedMeals.createdAt,
        updated_at: savedMeals.updatedAt,
      })
      .from(savedMeals)
      .where(eq(savedMeals.userId, userId))
      .orderBy(asc(savedMeals.createdAt), asc(savedMeals.id)),
  saved_meal_items: (db, userId) =>
    db
      .select({
        id: savedMealItems.id,
        saved_meal_id: savedMealItems.savedMealId,
        position: savedMealItems.position,
        food_id: savedMealItems.foodId,
        serving_id: savedMealItems.servingId,
        quantity: savedMealItems.quantity,
        quantity_unit: savedMealItems.quantityUnit,
        food_revision: savedMealItems.foodRevision,
      })
      .from(savedMealItems)
      .innerJoin(savedMeals, eq(savedMeals.id, savedMealItems.savedMealId))
      .where(eq(savedMeals.userId, userId))
      .orderBy(asc(savedMeals.createdAt), asc(savedMeals.id), asc(savedMealItems.position)),
  supplements: (db, userId) =>
    db
      .select({
        id: supplements.id,
        name: supplements.name,
        brand: supplements.brand,
        form: supplements.form,
        dose_count: supplements.doseCount,
        every_day: supplements.everyDay,
        label_count: supplements.labelCount,
        nutrients: supplements.nutrients,
        created_at: supplements.createdAt,
        updated_at: supplements.updatedAt,
      })
      .from(supplements)
      .where(eq(supplements.userId, userId))
      .orderBy(asc(supplements.createdAt), asc(supplements.id)),
  supplement_doses: (db, userId) =>
    db
      .select({
        id: supplementDoses.id,
        supplement_id: supplementDoses.supplementId,
        local_date: supplementDoses.localDate,
        taken_at: supplementDoses.takenAt,
        name: supplementDoses.name,
        form: supplementDoses.form,
        dose_count: supplementDoses.doseCount,
        nutrients: supplementDoses.nutrients,
        created_at: supplementDoses.createdAt,
      })
      .from(supplementDoses)
      .where(eq(supplementDoses.userId, userId))
      .orderBy(asc(supplementDoses.localDate), asc(supplementDoses.createdAt), asc(supplementDoses.id)),
  audit: (db, userId) =>
    db
      .select({
        id: auditEvents.id,
        kind: auditEvents.kind,
        actor_id: auditEvents.actorId,
        meta: auditEvents.meta,
        at: auditEvents.at,
      })
      .from(auditEvents)
      .where(eq(auditEvents.userId, userId))
      .orderBy(desc(auditEvents.at)),
};

export type ExportFormat = "json" | "csv";

// The export reads every section from one snapshot, so a saved meal's version and its items, or an
// entry and its day record, come from the same moment. The step-up transaction also consumes the
// challenge and writes an audit event, so it cannot be read only.
export const EXPORT_TRANSACTION = { isolationLevel: "repeatable read" } as const;

// Run it in a transaction with EXPORT_TRANSACTION. The sections read one after another, in order.
export async function collectExport(db: Executor, userId: string): Promise<Record<string, Row[]>> {
  const data: Record<string, Row[]> = {};
  for (const [name, read] of Object.entries(EXPORT_SECTIONS)) {
    data[name] = await read(db, userId);
  }
  return data;
}

export const csvCell = (value: unknown) => {
  const text =
    value instanceof Date
      ? value.toISOString()
      : typeof value === "object" && value !== null
        ? JSON.stringify(value)
        : String(value ?? "");
  // A leading =, +, -, @, tab, or carriage return would run as a formula in a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

// CSV: one row per record, with the section name first and the record as JSON, so every section
// fits one sheet without a shared column set.
export function renderExport(data: Record<string, Row[]>, format: ExportFormat): string {
  if (format === "json") return JSON.stringify({ exported_at: new Date().toISOString(), ...data }, null, 2);
  const lines = ["section,id,created_at,record"];
  for (const [section, rows] of Object.entries(data)) {
    for (const row of rows) {
      lines.push(
        [section, row.id ?? row.user_id ?? "", row.created_at ?? row.at ?? "", row].map(csvCell).join(","),
      );
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}
