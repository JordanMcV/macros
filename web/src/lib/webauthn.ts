export type PasskeyFailure = "cancelled" | "unsupported" | "exists" | "failed";

export class PasskeyError extends Error {
  readonly reason: PasskeyFailure;

  constructor(reason: PasskeyFailure) {
    super(reason);
    this.name = "PasskeyError";
    this.reason = reason;
  }
}

// Every WebAuthn method the ceremonies below call. A browser that lacks one gets the unsupported
// message, not a failure halfway through.
export const passkeysSupported = () =>
  typeof window !== "undefined" &&
  typeof window.PublicKeyCredential?.parseRequestOptionsFromJSON === "function" &&
  typeof window.PublicKeyCredential?.parseCreationOptionsFromJSON === "function" &&
  typeof window.PublicKeyCredential?.prototype?.toJSON === "function" &&
  typeof navigator.credentials?.get === "function" &&
  typeof navigator.credentials?.create === "function";

function toPasskeyError(error: unknown) {
  if (error instanceof PasskeyError) return error;
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "AbortError") return new PasskeyError("cancelled");
    if (error.name === "InvalidStateError") return new PasskeyError("exists");
  }
  return new PasskeyError("failed");
}

export async function getAssertion(options: PublicKeyCredentialRequestOptionsJSON) {
  if (!passkeysSupported()) throw new PasskeyError("unsupported");
  try {
    const credential = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
    });
    if (!(credential instanceof PublicKeyCredential)) throw new PasskeyError("cancelled");
    return credential.toJSON() as AuthenticationResponseJSON;
  } catch (error) {
    throw toPasskeyError(error);
  }
}

export async function createCredential(options: PublicKeyCredentialCreationOptionsJSON) {
  if (!passkeysSupported()) throw new PasskeyError("unsupported");
  try {
    const credential = await navigator.credentials.create({
      publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
    });
    if (!(credential instanceof PublicKeyCredential)) throw new PasskeyError("cancelled");
    return credential.toJSON() as RegistrationResponseJSON;
  } catch (error) {
    throw toPasskeyError(error);
  }
}
