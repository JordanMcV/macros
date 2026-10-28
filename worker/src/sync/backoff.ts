export const BASE_DELAY_MS = 60_000;
export const MAX_DELAY_MS = 6 * 60 * 60 * 1000;
// A source cannot push the next attempt further than this. The freshness alert covers longer stalls.
export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

const HTTP_DATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

// Delay in ms from Retry-After as delay-seconds or IMF-fixdate (RFC 9110 10.2.3). Anything else is
// ignored. A date in the past gives 0.
export function parseRetryAfter(value: string | null | undefined, now: Date): number | null {
  const text = value?.trim() ?? "";
  if (/^\d+$/.test(text)) {
    const ms = Number(text) * 1000;
    return Number.isSafeInteger(ms) ? ms : null;
  }
  if (HTTP_DATE.test(text)) {
    const at = Date.parse(text);
    return Number.isNaN(at) ? null : Math.max(0, at - now.getTime());
  }
  return null;
}

// next_allowed_at = now + min(60 s x 2^attempts, 6 h) with full jitter. `attempts` is the count before
// this failure, as an SQL `SET attempts = attempts + 1, next_allowed_at = ...` reads it, so the first
// failure waits up to 60 s. `random` is in [0, 1). A longer Retry-After wins, capped at 24 hours.
export function nextAllowedAt(input: {
  now: Date;
  attempts: number;
  random: number;
  retry_after?: string | null;
}): Date {
  const { now, attempts, random } = input;
  if (!(random >= 0 && random < 1)) {
    throw new RangeError(`random must be in [0, 1), got ${random}`);
  }
  if (!(Number.isInteger(attempts) && attempts >= 0)) {
    throw new RangeError(`attempts must be a non-negative integer, got ${attempts}`);
  }
  const ceiling = Math.min(BASE_DELAY_MS * 2 ** Math.min(attempts, 30), MAX_DELAY_MS);
  const jittered = Math.floor(random * ceiling);
  const parsed = parseRetryAfter(input.retry_after, now);
  const retryAfter = parsed === null ? null : Math.min(parsed, MAX_RETRY_AFTER_MS);
  const delay = retryAfter !== null && retryAfter > jittered ? retryAfter : jittered;
  return new Date(now.getTime() + delay);
}
