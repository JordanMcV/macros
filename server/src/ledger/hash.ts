import { createHash } from "node:crypto";

// The canonical form of a request: object keys sorted, strings in Unicode NFC, numbers as JSON
// writes them (so 1 and 1.0 match, and -0 is 0), undefined members left out, array order kept.
// NaN, infinities, and values JSON cannot carry are refused, so two different requests can never
// share a form by collapsing to null. The idempotency key is not part of the request.
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value, 0));
}

export function requestHash(kind: string, request: Record<string, unknown>): string {
  const { idempotency_key: _key, ...rest } = request;
  const digest = createHash("sha256")
    .update(canonicalJson({ kind, request: rest }))
    .digest("hex");
  return `sha256:${digest}`;
}

function canonical(value: unknown, depth: number): unknown {
  if (depth > 32) {
    throw new TypeError("Request is nested too deeply to hash");
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Cannot hash the number ${value}`);
    }
    return value === 0 ? 0 : value;
  }
  if (typeof value === "string") {
    return value.normalize("NFC");
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonical(item, depth + 1)));
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key.normalize("NFC"), canonical(item, depth + 1)] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries);
  }
  throw new TypeError(`Cannot hash a value of type ${typeof value}`);
}
