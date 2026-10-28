import { sql } from "drizzle-orm";
import { bigint, check, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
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
    // Null for host recovery, where shell access on host is the authority.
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
