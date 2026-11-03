import { localDate, mcpSchemas } from "@macros/shared";
import { lockProfile } from "../auth/epoch.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { userProfiles } from "../db/schema.ts";
import {
  createHealthToken,
  healthTokenLabel,
  healthTokenStart,
  listHealthTokens,
  revokeHealthToken,
} from "../health/tokens.ts";
import { log } from "../log.ts";
import { createInvite, disableUser, enableUser, inviteeName } from "./admin.ts";
import { describeMatches, findUsers, type UserMatch } from "./host-recovery.ts";

export interface HostAdminIo {
  db: Db;
  config: Config;
  out: (line: string) => void;
  err: (line: string) => void;
}

export const HOST_ADMIN_USAGE = [
  "usage: macros invite <display name>",
  "       macros user list",
  "       macros user disable <user id or display name>",
  "       macros user enable <user id or display name>",
  "       macros health-token create <user id or display name> <label> [start date YYYY-MM-DD]",
  "       macros health-token list <user id or display name>",
  "       macros health-token revoke <user id or display name> <token id>",
];

const USAGE_ERROR = 64;

// The admin actions of the web admin pages, with shell access on the host as the authority (SDD 9.1).
// Returns the exit code: 0 on success, 1 when the action fails, 64 for a usage error.
export async function hostAdminCommand(args: readonly string[], io: HostAdminIo): Promise<number> {
  const [command, ...rest] = args;
  if (command === "invite" && rest.length === 1) return invite(rest[0] ?? "", io);
  if (command === "user" && rest[0] === "list" && rest.length === 1) return listUsers(io);
  if (command === "user" && (rest[0] === "disable" || rest[0] === "enable") && rest.length === 2) {
    return setDisabled(rest[0], rest[1]?.trim() ?? "", io);
  }
  if (command === "health-token") {
    const [action, rawQuery = "", ...more] = rest;
    const query = rawQuery.trim();
    if (!query) {
      for (const line of HOST_ADMIN_USAGE) io.err(line);
      return USAGE_ERROR;
    }
    if (action === "create" && (more.length === 1 || more.length === 2)) {
      return createToken(query, more[0] ?? "", more[1], io);
    }
    if (action === "list" && more.length === 0) return listTokens(query, io);
    if (action === "revoke" && more.length === 1) return revokeToken(query, more[0] ?? "", io);
  }
  for (const line of HOST_ADMIN_USAGE) io.err(line);
  return USAGE_ERROR;
}

async function invite(rawName: string, io: HostAdminIo) {
  const name = inviteeName.safeParse(rawName);
  if (!name.success) {
    io.err("The display name must have 1 to 100 characters.");
    return USAGE_ERROR;
  }
  const link = await createInvite(io.db, io.config, "host", name.data);
  log.info("[Accounts] Host invite issued", { link_id: link.id });
  io.out(`Invite for ${name.data}, valid until ${link.expiresAt.toISOString()}:`);
  io.out(link.url);
  return 0;
}

async function listUsers(io: HostAdminIo) {
  const users = await io.db
    .select({
      userId: userProfiles.userId,
      displayName: userProfiles.displayName,
      role: userProfiles.role,
      disabledAt: userProfiles.disabledAt,
    })
    .from(userProfiles)
    .orderBy(userProfiles.createdAt);
  if (users.length === 0) {
    io.out("No users yet.");
    return 0;
  }
  for (const user of users) {
    const status = user.disabledAt ? "disabled" : "active";
    io.out(`${user.userId}  ${user.role.padEnd(6)}  ${status.padEnd(8)}  ${user.displayName}`);
  }
  return 0;
}

// The one user that the query names, or undefined after an error message.
async function findOne(query: string, io: HostAdminIo): Promise<UserMatch | undefined> {
  const matches = await findUsers(io.db, query);
  const [target] = matches;
  if (matches.length === 1 && target) return target;
  for (const line of describeMatches(query, matches)) io.err(line);
  return undefined;
}

async function setDisabled(action: "disable" | "enable", query: string, io: HostAdminIo) {
  if (!query) {
    for (const line of HOST_ADMIN_USAGE) io.err(line);
    return USAGE_ERROR;
  }
  const target = await findOne(query, io);
  if (!target) return 1;
  const name = target.displayName;
  const result =
    action === "disable"
      ? await disableUser(io.db, "host", target.userId)
      : await enableUser(io.db, "host", target.userId);
  switch (result) {
    case "disabled":
    case "enabled":
      log.info(`[Accounts] Host ${action}d a user`, { target_user_id: target.userId });
      io.out(
        result === "disabled"
          ? `Disabled ${name}. Their sessions and connected apps have ended.`
          : `Enabled ${name}. They can sign in again and must reconnect their apps.`,
      );
      return 0;
    case "already_disabled":
    case "already_enabled":
      io.out(`${name} is already ${action}d.`);
      return 0;
    case "last_admin":
      io.err(`${name} is the last active admin. macros keeps at least one active admin.`);
      return 1;
    case "not_found":
      io.err(`The user ${target.userId} no longer exists.`);
      return 1;
  }
}

// SDD 12.3: the Account page action, with shell access as the authority instead of a step-up.
async function createToken(query: string, rawLabel: string, rawStart: string | undefined, io: HostAdminIo) {
  const label = healthTokenLabel.safeParse(rawLabel);
  if (!label.success) {
    io.err("The label must have 1 to 100 characters.");
    return USAGE_ERROR;
  }
  if (rawStart !== undefined && !healthTokenStart.safeParse(rawStart).success) {
    io.err("The start date must be a date in the form YYYY-MM-DD.");
    return USAGE_ERROR;
  }
  const target = await findOne(query, io);
  if (!target) return 1;
  const result = await io.db.transaction(async (tx) => {
    const profile = await lockProfile(tx, target.userId);
    if (!profile) return "not_found";
    if (profile.disabledAt) return "disabled";
    const startDate = rawStart ?? localDate(new Date(), profile.timeZone);
    if (startDate > localDate(new Date(), profile.timeZone)) return "future";
    return createHealthToken(tx, profile, { label: label.data, startDate, via: "host" });
  });
  switch (result) {
    case "not_found":
      io.err(`The user ${target.userId} no longer exists.`);
      return 1;
    case "disabled":
      io.err(`${target.displayName} is disabled. Enable the user first.`);
      return 1;
    case "future":
      io.err("The start date cannot be after today in the user's time zone.");
      return 1;
    case "limit":
      io.err(`${target.displayName} already has 3 live tokens. Revoke one first.`);
      return 1;
  }
  log.info("[Health] Host created an export token", {
    target_user_id: target.userId,
    health_export_id: result.row.id,
  });
  io.out(
    `Health export token for ${target.displayName}, "${result.row.label}", from ${result.row.startDate}:`,
  );
  io.out(result.token);
  io.out("macros shows the token only this once. Paste it into the shortcut now.");
  return 0;
}

async function listTokens(query: string, io: HostAdminIo) {
  const target = await findOne(query, io);
  if (!target) return 1;
  const tokens = await listHealthTokens(io.db, target.userId);
  if (tokens.length === 0) {
    io.out(`${target.displayName} has no live Health export tokens.`);
    return 0;
  }
  for (const token of tokens) {
    const used = token.last_used_at ? `last used ${token.last_used_at.toISOString()}` : "never used";
    io.out(`${token.id}  from ${token.start_date}  ${used}  ${token.label}`);
  }
  return 0;
}

async function revokeToken(query: string, id: string, io: HostAdminIo) {
  const target = await findOne(query, io);
  if (!target) return 1;
  if (!mcpSchemas.id.safeParse(id).success || !(await revokeHealthToken(io.db, target.userId, id, "host"))) {
    io.err(`${target.displayName} has no live token ${id}.`);
    return 1;
  }
  log.info("[Health] Host revoked an export token", { target_user_id: target.userId, health_export_id: id });
  io.out(`Revoked the token. The shortcut that uses it stops working now.`);
  return 0;
}
