import { ApiError } from "../api/http.ts";
import { PasskeyError, type PasskeyFailure } from "./webauthn.ts";

const PASSKEY_MESSAGES: Record<PasskeyFailure, string> = {
  cancelled: "The passkey prompt closed before it finished. Try again.",
  unsupported: "This browser cannot use passkeys. Update it or use another browser.",
  exists: "This device already has a passkey for this account.",
  failed: "The passkey did not work. Try again.",
};

const RATE_LIMITED = "Too many attempts. Wait a minute and try again.";

const API_MESSAGES: Record<string, string> = {
  network_error: "macros did not answer. Check your connection and try again.",
  rate_limited: RATE_LIMITED,
  step_up_required: "Confirm with your passkey, then try again.",
  step_up_failed: "macros did not accept the passkey confirmation, or it took too long. Try again.",
  not_found: "This item no longer exists. Reload the page.",
  verification_failed: "macros did not accept this passkey. Try again.",
  last_passkey: "You cannot remove your last passkey. Add another passkey first.",
  credential_exists: "This passkey is already registered.",
};

// Maps an error to text for the user. `overrides` replaces the text for one passkey failure or
// one API error code on a page that needs its own wording.
export function describeError(error: unknown, overrides: Partial<Record<string, string>> = {}): string {
  if (error instanceof PasskeyError) return overrides[error.reason] ?? PASSKEY_MESSAGES[error.reason];
  if (error instanceof ApiError) {
    const text = overrides[error.code] ?? API_MESSAGES[error.code];
    if (text) return text;
    if (error.status === 401) return "Your session has ended. Sign in again.";
    if (error.status === 429) return RATE_LIMITED;
  }
  return "Something went wrong. Try again.";
}
