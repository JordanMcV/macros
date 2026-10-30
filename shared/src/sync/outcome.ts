import { MAX_DELAY_MS, nextAllowedAt } from "./backoff.ts";
import { classifyFailure, type Failure } from "./failures.ts";

export const MAX_UNIT_ATTEMPTS = 8;
export const BREAKER_THRESHOLD = 3;
export const BREAKER_OPEN_MS = MAX_DELAY_MS;

export type UnitAfterFailure =
  | { status: "pending"; attempts: number; next_allowed_at: Date; last_error: string }
  | { status: "quarantined"; attempts: number; next_allowed_at: null; last_error: string; alert: true };

// A permanent failure quarantines at once. A transient one backs off, and quarantines on the 8th
// failed attempt. Later units wait behind a quarantined unit until an admin retries or skips it.
export function unitAfterFailure(input: {
  attempts: number;
  failure: Failure;
  now: Date;
  random: number;
}): UnitAfterFailure {
  const attempts = input.attempts + 1;
  const classified = classifyFailure(input.failure);
  if (classified.class === "permanent") {
    return {
      status: "quarantined",
      attempts,
      next_allowed_at: null,
      last_error: classified.reason,
      alert: true,
    };
  }
  const last_error = describe(input.failure);
  if (attempts >= MAX_UNIT_ATTEMPTS) {
    return { status: "quarantined", attempts, next_allowed_at: null, last_error, alert: true };
  }
  return {
    status: "pending",
    attempts,
    next_allowed_at: nextAllowedAt({
      now: input.now,
      attempts: input.attempts,
      random: input.random,
      retry_after: classified.retry_after,
    }),
    last_error,
  };
}

export interface SourceBreaker {
  consecutive_failures: number;
  next_allowed_at: Date | null;
}

// Three failed attempts in a row open the breaker for 6 hours, with one alert. The next due attempt
// is the probe: another failure keeps it open without a new alert, and a success closes it.
export function sourceAfterAttempt(input: {
  breaker: SourceBreaker;
  succeeded: boolean;
  now: Date;
}): SourceBreaker & { alert: boolean } {
  if (input.succeeded) {
    return { consecutive_failures: 0, next_allowed_at: null, alert: false };
  }
  const consecutive_failures = input.breaker.consecutive_failures + 1;
  if (consecutive_failures < BREAKER_THRESHOLD) {
    return { consecutive_failures, next_allowed_at: input.breaker.next_allowed_at, alert: false };
  }
  return {
    consecutive_failures,
    next_allowed_at: new Date(input.now.getTime() + BREAKER_OPEN_MS),
    alert: consecutive_failures === BREAKER_THRESHOLD,
  };
}

function describe(failure: Failure): string {
  switch (failure.kind) {
    case "http":
      return `HTTP ${failure.status}`;
    case "network":
      return "Network error";
    case "timeout":
      return "Timed out";
    case "size_mismatch":
      return "Downloaded size did not match";
    case "disk_space":
      return `${(failure.free_bytes / 1024 ** 3).toFixed(1)} GiB free disk, under the ${Math.round(failure.needed_bytes / 1024 ** 3)} GiB needed`;
    default:
      return failure.kind;
  }
}
