import { api } from "../api/client.ts";
import type { StepUpAction } from "../api/contract.ts";
import { getAssertion } from "./webauthn.ts";

// SDD 9.1: a fresh passkey assertion, bound to the session, the action, and the target.
export async function stepUp(action: StepUpAction, target?: string) {
  const { token, options } = await api.stepUpOptions(action, target);
  const response = await getAssertion(options);
  const { stepUp: grant } = await api.stepUpVerify(token, response);
  return grant;
}
