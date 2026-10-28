import { APIError } from "better-auth/api";
import { currentAuthRequest } from "./request-context.ts";

// Code-replay tombstones live for one hour (grants.ts). That is safe only if no code exchange can
// still create a grant later than that. requestTimeout bounds receiving a request, not running it,
// so the exchange itself refuses to create a grant once it has run this long.
export const MAX_EXCHANGE_MS = 5 * 60 * 1000;

export function refuseIfExchangeTooSlow(now = Date.now()) {
  const request = currentAuthRequest();
  if (request && now - request.startedAt > MAX_EXCHANGE_MS) {
    throw new APIError("BAD_REQUEST", {
      error: "invalid_grant",
      error_description: "The exchange took too long.",
    });
  }
}
