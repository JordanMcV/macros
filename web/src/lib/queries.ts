import { queryOptions } from "@tanstack/react-query";
import { api } from "../api/client.ts";

export const queries = {
  session: queryOptions({ queryKey: ["session"], queryFn: api.getSession, staleTime: 60_000 }),
  account: queryOptions({ queryKey: ["account", "me"], queryFn: api.account }),
  passkeys: queryOptions({ queryKey: ["account", "passkeys"], queryFn: api.passkeys }),
  grants: queryOptions({ queryKey: ["account", "grants"], queryFn: api.grants }),
  adminUsers: queryOptions({ queryKey: ["admin", "users"], queryFn: api.adminUsers }),
  adminInvites: queryOptions({ queryKey: ["admin", "invites"], queryFn: api.adminInvites }),
  recentActivity: queryOptions({ queryKey: ["admin", "audit", "recent"], queryFn: () => api.audit(30) }),
};
