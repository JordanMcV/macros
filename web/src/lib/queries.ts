import { queryOptions } from "@tanstack/react-query";
import { api } from "../api/client.ts";

export const queries = {
  session: queryOptions({ queryKey: ["session"], queryFn: api.getSession, staleTime: 60_000 }),
  me: queryOptions({ queryKey: ["account", "me"], queryFn: api.me }),
  passkeys: queryOptions({ queryKey: ["account", "passkeys"], queryFn: api.passkeys }),
  connectedApps: queryOptions({ queryKey: ["account", "connected-apps"], queryFn: api.connectedApps }),
  adminUsers: queryOptions({ queryKey: ["admin", "users"], queryFn: api.adminUsers }),
  adminInvites: queryOptions({ queryKey: ["admin", "invites"], queryFn: api.adminInvites }),
  recentActivity: queryOptions({ queryKey: ["admin", "audit", "recent"], queryFn: () => api.audit(6) }),
};
