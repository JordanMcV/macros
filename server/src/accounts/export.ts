import { desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { auditEvents, oauthGrants, passkey, userProfiles } from "../db/schema.ts";

type Executor = Pick<Db, "select">;
type Row = Record<string, unknown>;

// One section per kind of data the user owns. M2 adds the diary, foods, goals, and day records here;
// both formats pick new sections up without other changes.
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

export async function collectExport(db: Executor, userId: string): Promise<Record<string, Row[]>> {
  const entries = await Promise.all(
    Object.entries(EXPORT_SECTIONS).map(async ([name, read]) => [name, await read(db, userId)] as const),
  );
  return Object.fromEntries(entries);
}

const csvCell = (value: unknown) => {
  const text =
    value instanceof Date
      ? value.toISOString()
      : typeof value === "object" && value !== null
        ? JSON.stringify(value)
        : String(value ?? "");
  // A leading =, +, - or @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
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
