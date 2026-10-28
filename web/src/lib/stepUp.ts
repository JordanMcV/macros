import { api } from "../api/client.ts";
import type { StepUpAction } from "../api/contract.ts";
import { getAssertion } from "./webauthn.ts";

// SDD 9.1: the server binds a challenge to the session, the action, and the target. The protected
// request carries the assertion, and the server consumes the challenge with the action.
export async function withStepUp<T>(
  action: StepUpAction,
  target: string | undefined,
  run: (stepUp: AuthenticationResponseJSON) => Promise<T>,
) {
  const { options } = await api.stepUpOptions(action, target);
  return run(await getAssertion(options));
}
