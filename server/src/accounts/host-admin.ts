import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { userProfiles } from "../db/schema.ts";
import { log } from "../log.ts";
import { createInvite, disableUser, enableUser, inviteeName } from "./admin.ts";
import { describeMatches, findUsers } from "./host-recovery.ts";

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

async function setDisabled(action: "disable" | "enable", query: string, io: HostAdminIo) {
  if (!query) {
    for (const line of HOST_ADMIN_USAGE) io.err(line);
    return USAGE_ERROR;
  }
  const matches = await findUsers(io.db, query);
  const [target] = matches;
  if (matches.length !== 1 || !target) {
    for (const line of describeMatches(query, matches)) io.err(line);
    return 1;
  }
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
