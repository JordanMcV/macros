import { AsyncLocalStorage } from "node:async_hooks";

type Fields = Record<string, unknown>;

export interface LogContext {
  request_id?: string;
  listener?: string;
  client_ip?: string;
  user_id?: string;
  client?: string;
}

const context = new AsyncLocalStorage<LogContext>();

export function withLogContext<T>(fields: LogContext, run: () => T): T {
  return context.run({ ...context.getStore(), ...fields }, run);
}

export const currentRequestId = () => context.getStore()?.request_id;

// Adds fields to the current request's context, for example user_id once a token is verified.
export function addLogContext(fields: LogContext) {
  const store = context.getStore();
  if (store) Object.assign(store, fields);
}

// SDD 15: tokens, codes, and passkey payloads never reach the log.
const SECRET_KEY =
  /token|code|secret|password|passkey|assertion|attestation|credential|authorization|cookie|challenge|signature|publickey|response|verifier|state|redirect/i;
const SAFE_KEYS = new Set(["error_code", "prompt_tokens", "completion_tokens"]);

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[truncated]";
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) && !SAFE_KEYS.has(key) ? "[redacted]" : redact(item, depth + 1),
    ]),
  );
}

function write(level: "info" | "warn" | "error", message: string, fields: Fields = {}) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    message,
    ...context.getStore(),
    ...(redact(fields) as Fields),
  });
  (level === "info" ? console.log : console.error)(line);
}

export const log = {
  info: (message: string, fields?: Fields) => write("info", message, fields),
  warn: (message: string, fields?: Fields) => write("warn", message, fields),
  error: (message: string, fields?: Fields) => write("error", message, fields),
};

// The first error code in the cause chain: a SQLSTATE such as "23505" under Drizzle's wrapper, or a
// system code such as "ECONNREFUSED".
export function errorCodeOf(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; current && typeof current === "object" && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

// Error messages from the database layer carry SQL and parameters, so log the class and code only.
export function describeError(error: unknown): Fields {
  if (!(error instanceof Error)) return { error_class: typeof error };
  const code = errorCodeOf(error);
  return { error_class: error.constructor.name, ...(code ? { error_code: code } : {}) };
}
