import { errorCodeOf, log } from "../log.ts";

// Deadlock and serialization failures: Postgres rolls the transaction back, and running it again is
// the documented remedy.
const RETRYABLE = new Set(["40P01", "40001"]);

export async function retryOnConflict<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const code = errorCodeOf(error);
      if (!code || !RETRYABLE.has(code) || attempt >= attempts) throw error;
      log.warn("[Db] Transaction conflict, retrying", { error_code: code, attempt });
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt + Math.random() * 20));
    }
  }
}
