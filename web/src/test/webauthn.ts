import { vi } from "vitest";

// A stand-in for the browser's WebAuthn JSON helpers. Options pass through unchanged, and each
// ceremony returns a fixed JSON response.
// withoutToJSON models a browser that has the parse helpers but not PublicKeyCredential.toJSON.
export function mockWebAuthn({ withoutToJSON = false } = {}) {
  class FakeCredential {
    readonly json: unknown;
    constructor(json: unknown) {
      this.json = json;
    }
    toJSON() {
      return this.json;
    }
    static parseRequestOptionsFromJSON = (options: unknown) => ({ parsed: "request", options });
    static parseCreationOptionsFromJSON = (options: unknown) => ({ parsed: "creation", options });
  }
  const get = vi.fn(
    async (_: unknown): Promise<unknown> => new FakeCredential({ id: "assertion", type: "public-key" }),
  );
  const create = vi.fn(
    async (_: unknown): Promise<unknown> => new FakeCredential({ id: "attestation", type: "public-key" }),
  );
  if (withoutToJSON) Object.defineProperty(FakeCredential.prototype, "toJSON", { value: undefined });
  vi.stubGlobal("PublicKeyCredential", FakeCredential);
  Object.defineProperty(navigator, "credentials", { value: { get, create }, configurable: true });
  const cancel = () => Promise.reject(new DOMException("closed", "NotAllowedError"));
  return { get, create, cancel };
}
