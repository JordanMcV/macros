import type {
  BasisSnapshot,
  HealthTotals,
  mcpSchemas,
  NutrientKey,
  NutrientMeta,
  ResolvedAmount,
} from "@macros/shared";
import { type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { LabelReading } from "../assistant/label.ts";
import type { FORMS, SupplementNutrient } from "../supplements/nutrients.ts";
import { user } from "./auth-schema.ts";

export * from "./auth-schema.ts";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

// One row per Better Auth user (SDD 10). disabled_at suspends the account; clearing it restores it.
export const userProfiles = pgTable(
  "user_profiles",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    displayName: text("display_name").notNull(),
    timeZone: text("time_zone").notNull(),
    role: text("role", { enum: ["admin", "member"] })
      .notNull()
      .default("member"),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    // Recovery and suspension increment it. Sessions, grants, device links, and step-up challenges
    // carry the value they were made under, and are valid only while it still matches.
    authEpoch: bigint("auth_epoch", { mode: "number" }).notNull().default(0),
    ...timestamps,
  },
  (table) => [check("user_profiles_role_check", sql`${table.role} in ('admin', 'member')`)],
);

// Bootstrap, invite, device link, and recovery codes (SDD 9.1). Only the SHA-256 hash of a code is
// stored. Bootstrap and invite links create a user, so they have no target.
export const accountLinks = pgTable(
  "account_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind", { enum: ["bootstrap", "invite", "device", "recovery"] }).notNull(),
    codeHash: text("code_hash").notNull().unique(),
    targetUserId: text("target_user_id").references(() => user.id, { onDelete: "cascade" }),
    // Null for host recovery, where shell access on the host is the authority.
    issuedBy: text("issued_by").references(() => user.id, { onDelete: "set null" }),
    reason: text("reason"),
    inviteeName: text("invitee_name"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    consumedUserId: text("consumed_user_id"),
    // The target's auth epoch when a device link was issued.
    authEpoch: bigint("auth_epoch", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("account_links_kind_check", sql`${table.kind} in ('bootstrap', 'invite', 'device', 'recovery')`),
    check(
      "account_links_target_check",
      sql`(${table.kind} in ('bootstrap', 'invite')) = (${table.targetUserId} is null)`,
    ),
    index("account_links_target_user_id_idx").on(table.targetUserId),
  ],
);

// Append-only. No foreign keys, so the trail outlives the users it mentions.
export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id"),
    actorId: text("actor_id"),
    kind: text("kind").notNull(),
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("audit_events_user_id_at_idx").on(table.userId, table.at),
    index("audit_events_kind_at_idx").on(table.kind, table.at),
  ],
);

// One row per OAuth connection: one authorization code and its refresh chain. The id is the "gid"
// claim in every access token, and /mcp checks it on every call (SDD 9.3).
export const oauthGrants = pgTable(
  "oauth_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    authorizationCodeId: text("authorization_code_id").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    scopes: text("scopes").array().notNull(),
    // The auth epoch of the session that authorized the code.
    authEpoch: bigint("auth_epoch", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedReason: text("revoked_reason"),
  },
  (table) => [index("oauth_grants_user_id_idx").on(table.userId)],
);

// Authorization codes presented after their first use. A grant created from one is revoked at birth.
// Kept for an hour: longer than a code lives (600 s) plus a bounded in-flight exchange (main.ts).
export const oauthCodeReplays = pgTable(
  "oauth_code_replays",
  {
    authorizationCodeId: text("authorization_code_id").primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("oauth_code_replays_created_at_idx").on(table.createdAt)],
);

// Single-use step-up challenges (SDD 9.1), bound to the session and to one action on one target.
export const stepUpChallenges = pgTable(
  "step_up_challenges",
  {
    challenge: text("challenge").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    scope: text("scope").notNull(),
    authEpoch: bigint("auth_epoch", { mode: "number" }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (table) => [index("step_up_challenges_user_id_idx").on(table.userId)],
);

// Binds a signed consent query to the session that started the authorization, and lets one decision
// use it (plan step 1.11). Rows live as long as the signed query can (10 minutes); pruned after an hour.
export const oauthConsentRequests = pgTable(
  "oauth_consent_requests",
  {
    sigHash: text("sig_hash").primaryKey(),
    sessionId: text("session_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (table) => [index("oauth_consent_requests_created_at_idx").on(table.createdAt)],
);

// Nutrient amounts are double precision: a JavaScript number round-trips exactly, so the domain code's
// full-precision values are stored as computed (rounding.ts rounds only for display). The checks
// reject negatives, NaN, and infinity; in Postgres NaN sorts above infinity.
const nutrientColumns = () => ({
  energyKcal: doublePrecision("energy_kcal"),
  energyKj: doublePrecision("energy_kj"),
  fatG: doublePrecision("fat_g"),
  saturatesG: doublePrecision("saturates_g"),
  carbohydrateG: doublePrecision("carbohydrate_g"),
  sugarsG: doublePrecision("sugars_g"),
  fibreG: doublePrecision("fibre_g"),
  proteinG: doublePrecision("protein_g"),
  saltG: doublePrecision("salt_g"),
});

const finiteNonNegative = (column: AnyPgColumn): SQL => sql`${column} >= 0 and ${column} < 'Infinity'`;
const finitePositive = (column: AnyPgColumn): SQL => sql`${column} > 0 and ${column} < 'Infinity'`;

// Each value of day_records.health_totals is a JSON number of at least 0, or JSON null.
const healthValues = (column: AnyPgColumn): SQL =>
  sql.join(
    ["energy_kcal", "protein_g", "carbohydrate_g", "fat_g"].map(
      (key) =>
        sql`(jsonb_typeof(${column} -> ${sql.raw(`'${key}'`)}) = 'null' or (jsonb_typeof(${column} -> ${sql.raw(`'${key}'`)}) = 'number' and (${column} ->> ${sql.raw(`'${key}'`)})::numeric >= 0))`,
    ),
    sql` and `,
  );

const nutrientChecks = (
  prefix: string,
  table: Record<keyof ReturnType<typeof nutrientColumns>, AnyPgColumn>,
) => Object.values(table).map((column) => check(`${prefix}_${column.name}_check`, finiteNonNegative(column)));

const nutrientsOf = <T extends Record<keyof ReturnType<typeof nutrientColumns>, AnyPgColumn>>(table: T) => ({
  energyKcal: table.energyKcal,
  energyKj: table.energyKj,
  fatG: table.fatG,
  saturatesG: table.saturatesG,
  carbohydrateG: table.carbohydrateG,
  sugarsG: table.sugarsG,
  fibreG: table.fibreG,
  proteinG: table.proteinG,
  saltG: table.saltG,
});

// Synced foods (Open Food Facts, CoFID) are visible to everyone and unique per source record. Custom
// foods belong to one user and are private in release 1 (SDD 10.1, 11.1). Per 100 g or per 100 ml by
// `basis`. Foods are never deleted, so diary references stay valid; synced foods retire instead.
export const foods = pgTable(
  "foods",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind", { enum: ["synced", "custom"] }).notNull(),
    source: text("source", { enum: ["off", "cofid", "custom"] }).notNull(),
    sourceId: text("source_id"),
    sourceRevision: text("source_revision"),
    normaliserVersion: integer("normaliser_version"),
    barcode: text("barcode"),
    name: text("name").notNull(),
    brand: text("brand"),
    basis: text("basis", { enum: ["mass", "volume"] }).notNull(),
    ...nutrientColumns(),
    nutrientMeta: jsonb("nutrient_meta")
      .$type<Partial<Record<NutrientKey, NutrientMeta>>>()
      .notNull()
      .default({}),
    preparation: text("preparation", { enum: ["as_sold", "prepared"] })
      .notNull()
      .default("as_sold"),
    inScope: boolean("in_scope").notNull().default(true),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    ownerUserId: text("owner_user_id").references(() => user.id, { onDelete: "cascade" }),
    visibility: text("visibility", { enum: ["public", "private"] }).notNull(),
    searchText: text("search_text").notNull(),
    // The page a custom food's values were read from, when the assistant looked it up.
    sourceUrl: text("source_url"),
    ...timestamps,
  },
  (table) => [
    check("foods_kind_check", sql`${table.kind} in ('synced', 'custom')`),
    check("foods_basis_check", sql`${table.basis} in ('mass', 'volume')`),
    check("foods_preparation_check", sql`${table.preparation} in ('as_sold', 'prepared')`),
    check("foods_visibility_check", sql`${table.visibility} in ('public', 'private')`),
    check(
      "foods_synced_check",
      sql`${table.kind} <> 'synced' or (${table.source} in ('off', 'cofid') and ${table.sourceId} is not null and ${table.sourceRevision} is not null and ${table.normaliserVersion} is not null and ${table.ownerUserId} is null and ${table.visibility} = 'public')`,
    ),
    check(
      "foods_custom_check",
      sql`${table.kind} <> 'custom' or (${table.source} = 'custom' and ${table.ownerUserId} is not null and ${table.visibility} = 'private')`,
    ),
    check("foods_barcode_check", sql`${table.barcode} ~ '^[0-9]{1,24}$'`),
    check("foods_name_check", sql`length(${table.name}) between 1 and 200`),
    check(
      "foods_source_url_check",
      sql`${table.sourceUrl} is null or (${table.kind} = 'custom' and length(${table.sourceUrl}) <= 2000 and ${table.sourceUrl} ~ '^https?://')`,
    ),
    ...nutrientChecks("foods", nutrientsOf(table)),
    uniqueIndex("foods_source_source_id_unique")
      .on(table.source, table.sourceId)
      .where(sql`${table.kind} = 'synced'`),
    index("foods_search_text_trgm_idx").using("gin", table.searchText.op("gin_trgm_ops")),
    index("foods_barcode_idx").on(table.barcode),
    index("foods_owner_user_id_idx").on(table.ownerUserId),
  ],
);

// Serving ids are stable. A changed weight inserts a new row and retires the old one, so an entry
// that names a serving always converts the way it did. `source_key` matches a re-imported serving.
export const foodServings = pgTable(
  "food_servings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    foodId: uuid("food_id")
      .notNull()
      .references(() => foods.id),
    sourceKey: text("source_key"),
    label: text("label").notNull(),
    amount: doublePrecision("amount").notNull(),
    unit: text("unit", { enum: ["g", "ml", "item"] }).notNull(),
    grams: doublePrecision("grams"),
    ml: doublePrecision("ml"),
    revision: integer("revision").notNull().default(1),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("food_servings_id_food_id_unique").on(table.id, table.foodId),
    check("food_servings_unit_check", sql`${table.unit} in ('g', 'ml', 'item')`),
    check("food_servings_amount_check", finitePositive(table.amount)),
    check("food_servings_grams_check", finitePositive(table.grams)),
    check("food_servings_ml_check", finitePositive(table.ml)),
    check("food_servings_size_check", sql`${table.grams} is not null or ${table.ml} is not null`),
    check("food_servings_label_check", sql`length(${table.label}) between 1 and 100`),
    check("food_servings_revision_check", sql`${table.revision} > 0`),
    index("food_servings_live_idx")
      .on(table.foodId, table.createdAt, table.id)
      .where(sql`${table.retiredAt} is null`),
    uniqueIndex("food_servings_food_id_source_key_unique")
      .on(table.foodId, table.sourceKey)
      .where(sql`${table.retiredAt} is null and ${table.sourceKey} is not null`),
  ],
);

// One row per diary entry. Consumed amounts and the basis used are snapshots (SDD 10.4), so later
// food changes never touch past days. Quick-add entries have no food, quantity, or snapshot.
// Quantity bounds match the shared domain code (MAX_AMOUNT, MAX_SERVINGS).
export const diaryEntries = pgTable(
  "diary_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    localDate: date("local_date", { mode: "string" }).notNull(),
    meal: text("meal", { enum: ["breakfast", "lunch", "dinner", "snacks"] }).notNull(),
    foodId: uuid("food_id").references(() => foods.id),
    servingId: uuid("serving_id"),
    quantity: doublePrecision("quantity"),
    quantityUnit: text("quantity_unit", { enum: ["g", "ml", "serving"] }),
    // The resolved amount in the basis unit: grams on a mass basis, millilitres on a volume basis.
    amount: doublePrecision("amount"),
    ...nutrientColumns(),
    basisSnapshot: jsonb("basis_snapshot").$type<BasisSnapshot>(),
    // How the quantity became `amount` at log or edit time: directly, by a serving, or by density.
    conversion: jsonb("conversion").$type<Pick<ResolvedAmount, "via" | "grams_per_ml">>(),
    foodLabel: text("food_label").notNull(),
    servingLabel: text("serving_label"),
    sourceRevision: text("source_revision"),
    normaliserVersion: integer("normaliser_version"),
    client: text("client").notNull(),
    // A plain reference: the ledger row is never deleted, and undo may point entries at new operations.
    operationId: uuid("operation_id").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedTimeZone: text("resolved_time_zone").notNull(),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      name: "diary_entries_serving_food_fk",
      columns: [table.servingId, table.foodId],
      foreignColumns: [foodServings.id, foodServings.foodId],
    }),
    check("diary_entries_meal_check", sql`${table.meal} in ('breakfast', 'lunch', 'dinner', 'snacks')`),
    check("diary_entries_quantity_unit_check", sql`${table.quantityUnit} in ('g', 'ml', 'serving')`),
    // A food entry has a quantity, an amount, and a snapshot; a quick-add entry has none of them.
    check(
      "diary_entries_food_shape_check",
      sql`(${table.foodId} is null) = (${table.quantity} is null) and (${table.foodId} is null) = (${table.quantityUnit} is null) and (${table.foodId} is null) = (${table.amount} is null) and (${table.foodId} is null) = (${table.basisSnapshot} is null) and (${table.foodId} is null) = (${table.conversion} is null)`,
    ),
    // MATCH SIMPLE skips the composite key when food_id is null, so a serving needs a food here.
    check(
      "diary_entries_serving_check",
      sql`(${table.servingId} is not null) = (${table.quantityUnit} is not distinct from 'serving') and (${table.servingId} is null or ${table.foodId} is not null)`,
    ),
    check(
      "diary_entries_quantity_check",
      sql`${table.quantity} is null or (${table.quantity} > 0 and ${table.quantity} <= case when ${table.quantityUnit} = 'serving' then 50 else 5000 end)`,
    ),
    check("diary_entries_amount_check", finitePositive(table.amount)),
    check("diary_entries_version_check", sql`${table.version} > 0`),
    check("diary_entries_food_label_check", sql`length(${table.foodLabel}) between 1 and 200`),
    check("diary_entries_serving_label_check", sql`length(${table.servingLabel}) <= 100`),
    check("diary_entries_client_check", sql`length(${table.client}) between 1 and 100`),
    ...nutrientChecks("diary_entries", nutrientsOf(table)),
    index("diary_entries_user_id_local_date_idx")
      .on(table.userId, table.localDate)
      .where(sql`${table.deletedAt} is null`),
    index("diary_entries_user_id_food_id_idx").on(table.userId, table.foodId),
  ],
);

// The operation ledger (SDD 10.1, D10). Rows are never deleted, so a late replay of a key is always
// detected. Triggers refuse deletes and any update except completing a pending row once and setting
// undone_by once (migrations 0011 and 0013). The key is claimed in the same transaction as the
// mutation.
export const operations = pgTable(
  "operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id),
    grantId: uuid("grant_id"),
    client: text("client").notNull(),
    kind: text("kind", {
      enum: [
        "log_foods",
        "quick_add",
        "create_food",
        "update_entry",
        "delete_entries",
        "copy_meal",
        "set_day",
        "undo",
        "set_goal",
        "log_saved_meal",
        "create_saved_meal",
      ],
    }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    resolvedDate: date("resolved_date", { mode: "string" }),
    resolvedTimeZone: text("resolved_time_zone"),
    // "pending" exists only inside the claiming transaction, until the mutation completes.
    status: text("status", { enum: ["pending", "applied", "rejected"] }).notNull(),
    affected: jsonb("affected").$type<string[]>().notNull().default([]),
    beforeImages: jsonb("before_images").$type<unknown[]>().notNull().default([]),
    result: jsonb("result").$type<unknown>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    undoneBy: uuid("undone_by"),
  },
  (table) => [
    unique("operations_user_client_key_unique").on(table.userId, table.client, table.idempotencyKey),
    check(
      "operations_kind_check",
      sql`${table.kind} in ('log_foods', 'quick_add', 'create_food', 'update_entry', 'delete_entries', 'copy_meal', 'set_day', 'undo', 'set_goal', 'log_saved_meal', 'create_saved_meal')`,
    ),
    check("operations_status_check", sql`${table.status} in ('pending', 'applied', 'rejected')`),
    check("operations_idempotency_key_check", sql`length(${table.idempotencyKey}) between 8 and 128`),
    index("operations_user_id_created_at_idx").on(table.userId, table.createdAt),
  ],
);

// A named group of foods with quantities, private to its owner (SDD 10.7). It stores no nutrients:
// logging converts each item from the current food row. A delete only sets deleted_at.
export const savedMeals = pgTable(
  "saved_meals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    version: integer("version").notNull().default(1),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    check(
      "saved_meals_name_check",
      sql`length(${table.name}) between 1 and 100 and ${table.name} = btrim(${table.name})`,
    ),
    check("saved_meals_version_check", sql`${table.version} > 0`),
    uniqueIndex("saved_meals_user_id_name_unique")
      .on(table.userId, sql`lower(${table.name})`)
      .where(sql`${table.deletedAt} is null`),
  ],
);

// Items have no user_id: every query reaches them through an owned parent. Foods and servings are
// never deleted while an item names them. Quantity bounds match diary_entries.
export const savedMealItems = pgTable(
  "saved_meal_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    savedMealId: uuid("saved_meal_id")
      .notNull()
      .references(() => savedMeals.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    foodId: uuid("food_id")
      .notNull()
      .references(() => foods.id),
    servingId: uuid("serving_id"),
    quantity: doublePrecision("quantity").notNull(),
    quantityUnit: text("quantity_unit", { enum: ["g", "ml", "serving"] }).notNull(),
    // The food fingerprint (diary/fingerprint.ts) when the item was saved.
    foodRevision: text("food_revision").notNull(),
  },
  (table) => [
    foreignKey({
      name: "saved_meal_items_serving_food_fk",
      columns: [table.servingId, table.foodId],
      foreignColumns: [foodServings.id, foodServings.foodId],
    }),
    unique("saved_meal_items_saved_meal_id_position_unique").on(table.savedMealId, table.position),
    check("saved_meal_items_position_check", sql`${table.position} >= 0 and ${table.position} < 20`),
    check("saved_meal_items_quantity_unit_check", sql`${table.quantityUnit} in ('g', 'ml', 'serving')`),
    check(
      "saved_meal_items_serving_check",
      sql`(${table.servingId} is not null) = (${table.quantityUnit} = 'serving')`,
    ),
    check(
      "saved_meal_items_quantity_check",
      sql`${table.quantity} > 0 and ${table.quantity} <= case when ${table.quantityUnit} = 'serving' then 50 else 5000 end`,
    ),
    check("saved_meal_items_food_revision_check", sql`length(${table.foodRevision}) between 1 and 64`),
  ],
);

// Goal history (SDD 14). The goal for a date is the row with the latest effective_from on or before it.
export const goals = pgTable(
  "goals",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    energyKcal: doublePrecision("energy_kcal"),
    proteinG: doublePrecision("protein_g"),
    carbohydrateG: doublePrecision("carbohydrate_g"),
    fatG: doublePrecision("fat_g"),
    ...timestamps,
  },
  (table) => [
    primaryKey({ name: "goals_pkey", columns: [table.userId, table.effectiveFrom] }),
    check("goals_energy_kcal_check", finiteNonNegative(table.energyKcal)),
    check("goals_protein_g_check", finiteNonNegative(table.proteinG)),
    check("goals_carbohydrate_g_check", finiteNonNegative(table.carbohydrateG)),
    check("goals_fat_g_check", finiteNonNegative(table.fatG)),
  ],
);

// Per-day water, exercise, and notes. completed_at and edited_after_completion are history: the
// diary no longer sets them (SDD 14), the account export includes them, and the retired Health
// shortcut claim still reads completed_at.
export const dayRecords = pgTable(
  "day_records",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    localDate: date("local_date", { mode: "string" }).notNull(),
    waterMl: doublePrecision("water_ml"),
    exerciseKcal: doublePrecision("exercise_kcal"),
    notes: text("notes"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    editedAfterCompletion: boolean("edited_after_completion").notNull().default(false),
    // The Apple Health export (SDD 12.3): when a claim handed the day out, the four values it handed
    // out, and the sample time it gave. All three are null until a claim, and "Send again" clears them.
    healthClaimedAt: timestamp("health_claimed_at", { withTimezone: true }),
    healthTotals: jsonb("health_totals").$type<HealthTotals>(),
    healthAt: timestamp("health_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    primaryKey({ name: "day_records_pkey", columns: [table.userId, table.localDate] }),
    check("day_records_water_ml_check", finiteNonNegative(table.waterMl)),
    check("day_records_exercise_kcal_check", finiteNonNegative(table.exerciseKcal)),
    check("day_records_notes_check", sql`length(${table.notes}) <= 2000`),
    check(
      "day_records_health_check",
      sql`(${table.healthClaimedAt} is null) = (${table.healthTotals} is null) and (${table.healthClaimedAt} is null) = (${table.healthAt} is null)`,
    ),
    // Exactly the four keys, each a non-negative number or null (shared/src/health.ts).
    check(
      "day_records_health_totals_check",
      sql`${table.healthTotals} is null or (jsonb_typeof(${table.healthTotals}) = 'object' and ${table.healthTotals} ?& array['energy_kcal', 'protein_g', 'carbohydrate_g', 'fat_g'] and ${table.healthTotals} - array['energy_kcal', 'protein_g', 'carbohydrate_g', 'fat_g'] = '{}'::jsonb and ${healthValues(table.healthTotals)})`,
    ),
  ],
);

// A Health export token (SDD 12.3). Only the SHA-256 digest of the token is stored. It is live while
// it is not revoked and its auth epoch is the user's, so recovery and suspension end it for good.
// It never claims a day before start_date.
export const healthTokens = pgTable(
  "health_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    tokenDigest: text("token_digest").notNull().unique(),
    label: text("label").notNull(),
    startDate: date("start_date", { mode: "string" }).notNull(),
    authEpoch: bigint("auth_epoch", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    check("health_tokens_token_digest_check", sql`${table.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      "health_tokens_label_check",
      sql`length(${table.label}) between 1 and 100 and ${table.label} = btrim(${table.label})`,
    ),
    index("health_tokens_user_id_idx").on(table.userId),
  ],
);

// A one-time code from the /app/link page, exchanged once by the iPhone app for an app token. Only
// the SHA-256 digest of the code is stored. challenge is the app's PKCE S256 challenge. It is valid for 60 seconds, and only while its auth epoch is the user's.
export const appLinkCodes = pgTable(
  "app_link_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    codeDigest: text("code_digest").notNull().unique(),
    challenge: text("challenge").notNull(),
    authEpoch: bigint("auth_epoch", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (table) => [
    check("app_link_codes_code_digest_check", sql`${table.codeDigest} ~ '^[0-9a-f]{64}$'`),
    check("app_link_codes_challenge_check", sql`${table.challenge} ~ '^[A-Za-z0-9_-]{43}$'`),
    index("app_link_codes_user_id_idx").on(table.userId),
  ],
);

// An iPhone app token. Like a Health export token, only its SHA-256 digest is stored, and it is live
// while it is not revoked and its auth epoch is the user's.
export const appTokens = pgTable(
  "app_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    tokenDigest: text("token_digest").notNull().unique(),
    deviceName: text("device_name").notNull(),
    authEpoch: bigint("auth_epoch", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    check("app_tokens_token_digest_check", sql`${table.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      "app_tokens_device_name_check",
      sql`length(${table.deviceName}) between 1 and 100 and ${table.deviceName} = btrim(${table.deviceName})`,
    ),
    index("app_tokens_user_id_idx").on(table.userId),
  ],
);

// A food the assistant read from a web page or a label photo, waiting for the user to confirm it. The values are kept
// here so that confirming creates exactly what was shown; the model never types them again.
export const assistantProposals = pgTable(
  "assistant_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    proposal: jsonb("proposal").$type<AssistantProposal>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Set once by the first confirm; a repeated confirm returns the same food and entry.
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    result: jsonb("result"),
  },
  (table) => [index("assistant_proposals_user_id_idx").on(table.userId)],
);

export interface AssistantProposal {
  name: string;
  brand: string | null;
  serving_name: string;
  serving_grams: number | null;
  // Null only for a label whose energy could not be read; the user then types it.
  kcal: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  source_url: string | null;
  source_kind: "official" | "third_party" | "label";
  // The meal and the day (an ISO date) the user named, if any.
  meal?: (typeof mcpSchemas.MEALS)[number] | null;
  date?: string | null;
  // For a label: the values as printed and the amount eaten, in the unit of the label.
  label?: {
    reading: LabelReading;
    amount: number;
    unit: "g" | "ml";
    // Set when the amount is a number of the label's own servings.
    serving_count: number | null;
  };
}

// Daily activity totals that the iPhone app reads from Apple Health and uploads. Each value is null
// when Health has none.
export const healthDayMetrics = pgTable(
  "health_day_metrics",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    localDate: date("local_date", { mode: "string" }).notNull(),
    activeKcal: doublePrecision("active_kcal"),
    basalKcal: doublePrecision("basal_kcal"),
    steps: doublePrecision("steps"),
    weightKg: doublePrecision("weight_kg"),
    ...timestamps,
  },
  (table) => [
    primaryKey({ name: "health_day_metrics_pkey", columns: [table.userId, table.localDate] }),
    check("health_day_metrics_active_kcal_check", finiteNonNegative(table.activeKcal)),
    check("health_day_metrics_basal_kcal_check", finiteNonNegative(table.basalKcal)),
    check("health_day_metrics_steps_check", finiteNonNegative(table.steps)),
    check("health_day_metrics_weight_kg_check", finiteNonNegative(table.weightKg)),
  ],
);

type SupplementForm = (typeof FORMS)[number];
const supplementForm = (form: AnyPgColumn) =>
  sql`${form} in ('tablet', 'capsule', 'gummy', 'sachet', 'scoop', 'drop', 'spray', 'ml')`;

// A supplement the user saved. The nutrient amounts are as the label prints them, for label_count
// pieces; one dose is dose_count pieces. Supplements are separate from foods and the food diary.
export const supplements = pgTable(
  "supplements",
  {
    id: uuid("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    brand: text("brand"),
    form: text("form").$type<SupplementForm>().notNull(),
    doseCount: integer("dose_count").notNull(),
    // False for a supplement the user takes only when needed.
    everyDay: boolean("every_day").notNull(),
    labelCount: integer("label_count").notNull(),
    nutrients: jsonb("nutrients").$type<SupplementNutrient[]>().notNull(),
    ...timestamps,
  },
  (table) => [
    check("supplements_name_check", sql`length(${table.name}) between 1 and 100`),
    check("supplements_brand_check", sql`length(${table.brand}) between 1 and 100`),
    check("supplements_form_check", supplementForm(table.form)),
    check("supplements_dose_count_check", sql`${table.doseCount} between 1 and 100`),
    check("supplements_label_count_check", sql`${table.labelCount} between 1 and 100`),
    check("supplements_nutrients_check", sql`jsonb_typeof(${table.nutrients}) = 'array'`),
    index("supplements_user_id_idx").on(table.userId),
  ],
);

// One logged dose, at most one per supplement and day. It keeps the name and the nutrients of the
// dose, so a later edit or delete of the supplement does not change it.
export const supplementDoses = pgTable(
  "supplement_doses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    supplementId: uuid("supplement_id").references(() => supplements.id, { onDelete: "set null" }),
    localDate: date("local_date", { mode: "string" }).notNull(),
    // Null for a dose logged for another day than the day of logging.
    takenAt: timestamp("taken_at", { withTimezone: true }),
    name: text("name").notNull(),
    form: text("form").$type<SupplementForm>().notNull(),
    doseCount: integer("dose_count").notNull(),
    nutrients: jsonb("nutrients").$type<SupplementNutrient[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("supplement_doses_supplement_id_local_date_unique").on(table.supplementId, table.localDate),
    check("supplement_doses_name_check", sql`length(${table.name}) between 1 and 100`),
    check("supplement_doses_form_check", supplementForm(table.form)),
    check("supplement_doses_dose_count_check", sql`${table.doseCount} between 1 and 100`),
    check("supplement_doses_nutrients_check", sql`jsonb_typeof(${table.nutrients}) = 'array'`),
    index("supplement_doses_user_id_local_date_idx").on(table.userId, table.localDate),
  ],
);

// One row per sync source (SDD 10.1, 11.4). The cursor moves only with contiguous terminal units;
// cursor_seq is the seq of the last unit it covers. open_gaps lists skipped intervals that still need
// a re-seed. The breaker uses consecutive_failures and next_allowed_at (SDD 11.5).
// A time range the cursor passed without applying it: a skipped unit, or a unit discovered after a
// later one. A unit without a time range has a gap with no range. Only a re-seed closes a gap.
export interface OpenGap {
  from: string | null;
  to: string | null;
  unit_id: string;
  reason?: string;
}

export const syncSources = pgTable(
  "sync_sources",
  {
    source: text("source").primaryKey(),
    enabled: boolean("enabled").notNull().default(true),
    cursor: text("cursor"),
    cursorSeq: integer("cursor_seq").notNull().default(0),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    nextAllowedAt: timestamp("next_allowed_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    newestUpstreamAt: timestamp("newest_upstream_at", { withTimezone: true }),
    // Set when the source went stale and its alert went out; cleared when it is fresh again.
    staleSince: timestamp("stale_since", { withTimezone: true }),
    openGaps: jsonb("open_gaps").$type<OpenGap[]>().notNull().default([]),
    ...timestamps,
  },
  (table) => [
    check("sync_sources_source_check", sql`${table.source} ~ '^[a-z][a-z0-9_-]{0,31}$'`),
    check("sync_sources_cursor_seq_check", sql`${table.cursorSeq} >= 0`),
    check("sync_sources_failures_check", sql`${table.consecutiveFailures} >= 0`),
    check("sync_sources_open_gaps_check", sql`jsonb_typeof(${table.openGaps}) = 'array'`),
  ],
);

// The manifest: one row per unit of work, in source order. applied and skipped are terminal.
export const syncUnits = pgTable(
  "sync_units",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: text("source")
      .notNull()
      .references(() => syncSources.source),
    unitId: text("unit_id").notNull(),
    seq: integer("seq").notNull(),
    status: text("status", { enum: ["pending", "running", "applied", "quarantined", "skipped"] })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAllowedAt: timestamp("next_allowed_at", { withTimezone: true }),
    url: text("url"),
    size: bigint("size", { mode: "number" }),
    etag: text("etag"),
    // The cursor value once this unit is applied, and the time range it covers (for open gaps).
    cursor: text("cursor").notNull(),
    rangeFrom: timestamp("range_from", { withTimezone: true }),
    rangeTo: timestamp("range_to", { withTimezone: true }),
    readCount: integer("read_count").notNull().default(0),
    insertedCount: integer("inserted_count").notNull().default(0),
    updatedCount: integer("updated_count").notNull().default(0),
    unchangedCount: integer("unchanged_count").notNull().default(0),
    rejectedCount: integer("rejected_count").notNull().default(0),
    lastError: text("last_error"),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique("sync_units_source_unit_id_unique").on(table.source, table.unitId),
    unique("sync_units_source_seq_unique").on(table.source, table.seq),
    check(
      "sync_units_status_check",
      sql`${table.status} in ('pending', 'running', 'applied', 'quarantined', 'skipped')`,
    ),
    check("sync_units_seq_check", sql`${table.seq} > 0`),
    check("sync_units_attempts_check", sql`${table.attempts} >= 0`),
    check(
      "sync_units_counts_check",
      sql`${table.readCount} >= 0 and ${table.insertedCount} >= 0 and ${table.updatedCount} >= 0 and ${table.unchangedCount} >= 0 and ${table.rejectedCount} >= 0`,
    ),
    check("sync_units_size_check", sql`${table.size} is null or ${table.size} >= 0`),
    check(
      "sync_units_range_check",
      sql`${table.rangeFrom} is null or ${table.rangeTo} is null or ${table.rangeFrom} <= ${table.rangeTo}`,
    ),
    check("sync_units_applied_check", sql`(${table.status} = 'applied') = (${table.appliedAt} is not null)`),
    index("sync_units_source_open_idx")
      .on(table.source, table.seq)
      .where(sql`${table.status} not in ('applied', 'skipped')`),
  ],
);

// Bad records (SDD 11.5): written and skipped, so the unit continues.
export const syncRejects = pgTable(
  "sync_rejects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: text("source").notNull(),
    unitId: text("unit_id").notNull(),
    sourceId: text("source_id"),
    reason: text("reason").notNull(),
    detail: text("detail"),
    payload: jsonb("payload").$type<unknown>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "sync_rejects_unit_fk",
      columns: [table.source, table.unitId],
      foreignColumns: [syncUnits.source, syncUnits.unitId],
    }),
    index("sync_rejects_source_unit_idx").on(table.source, table.unitId),
  ],
);
