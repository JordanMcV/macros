import type { sync } from "@macros/shared";

// A failure an adapter names, so the runner can classify it (SDD 11.5).
export class SyncFailure extends Error {
  readonly failure: sync.Failure;
  constructor(failure: sync.Failure) {
    super(failure.kind);
    this.failure = failure;
  }
}

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

// Maps what went wrong while fetching or reading a unit to a failure kind. A cause chain is followed,
// because fetch wraps socket errors ("fetch failed" with the system error as its cause). Anything
// unrecognised counts as transient, so it is retried with backoff rather than quarantined.
export function failureFromError(error: unknown): sync.Failure {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    if (current instanceof SyncFailure) {
      return current.failure;
    }
    const { name, code } = current as { name?: unknown; code?: unknown };
    if (name === "AbortError" || name === "TimeoutError") {
      return { kind: "timeout" };
    }
    if (typeof code === "string" && code.startsWith("Z_")) {
      return { kind: "bad_gzip" };
    }
    if (typeof code === "string" && NETWORK_CODES.has(code)) {
      return { kind: "network" };
    }
    if (current instanceof SyntaxError) {
      return { kind: "parse_failure" };
    }
    current = (current as { cause?: unknown }).cause;
  }
  return { kind: "network" };
}

// node-postgres raises these without a SQLSTATE when the session is gone.
const DRIVER_LOSS_MESSAGES = new Set([
  "Connection terminated",
  "Connection terminated unexpectedly",
  "Client was closed and is not queryable",
  "Client has encountered a connection error and is not queryable",
]);

// For errors from the database client only, never from an adapter. Postgres ended the session (class
// 57P: admin shutdown, crash shutdown, cannot connect now) or the connection broke (class 08). The
// first SQLSTATE in the cause chain decides, since Drizzle wraps driver errors; only an error with no
// SQLSTATE falls back to the driver's exact messages.
export function isConnectionLoss(error: unknown): boolean {
  const chain: Array<{ code?: unknown; message?: unknown }> = [];
  for (let current: unknown = error; current && chain.length < 5; ) {
    chain.push(current as { code?: unknown; message?: unknown });
    current = (current as { cause?: unknown }).cause;
  }
  const sqlState = chain
    .map((link) => link.code)
    .find((code) => typeof code === "string" && /^[0-9A-Z]{5}$/.test(code));
  if (typeof sqlState === "string") {
    return /^57P0[1-3]$/.test(sqlState) || sqlState.startsWith("08");
  }
  return chain.some((link) => typeof link.message === "string" && DRIVER_LOSS_MESSAGES.has(link.message));
}

// A non-2xx response, with its Retry-After header for the backoff.
export function httpFailure(response: Pick<Response, "status" | "headers">): SyncFailure {
  return new SyncFailure({
    kind: "http",
    status: response.status,
    retry_after: response.headers.get("retry-after"),
  });
}

// A download whose size differs from what the index or Content-Length stated.
export function checkSize(expected: number | null, actual: number): void {
  if (expected !== null && expected !== actual) {
    throw new SyncFailure({ kind: "size_mismatch" });
  }
}
