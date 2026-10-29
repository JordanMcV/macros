import { APIError } from "better-auth/api";
import { currentAuthRequest } from "./request-context.ts";

// Code-replay tombstones live for one hour (grants.ts). That is safe only if no code exchange can
// still create a grant later than that. requestTimeout bounds receiving a request, not running it,
// so the exchange itself refuses, and revokes, a grant once it has run this long.
export const MAX_EXCHANGE_MS = 5 * 60 * 1000;

let clock = () => Date.now();
// Tests only.
export function setExchangeClock(next: () => number) {
  clock = next;
}

export function exchangeTooSlow(): boolean {
  const request = currentAuthRequest();
  return !!request && clock() - request.startedAt > MAX_EXCHANGE_MS;
}

export function refuseIfExchangeTooSlow() {
  if (exchangeTooSlow()) {
    throw new APIError("BAD_REQUEST", {
      error: "invalid_grant",
      error_description: "The exchange took too long.",
    });
  }
}
