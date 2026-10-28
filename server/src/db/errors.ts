// The first error code in the cause chain: a SQLSTATE such as "23505" under Drizzle's wrapper, or a
// system code such as "ECONNREFUSED".
export function errorCode(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; current && typeof current === "object" && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export const UNIQUE_VIOLATION = "23505";
