// What went wrong in one unit attempt (SDD 11.5). `parse_failure` means the whole file failed to
// parse; a bad record is a reject, not a failure. `size_mismatch` is a download shorter or longer than
// the expected size, which a retry can fix.
export type Failure =
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "http"; status: number; retry_after?: string | null }
  | { kind: "size_mismatch" }
  | { kind: "bad_gzip" }
  | { kind: "parse_failure" }
  // `rejected` includes `nameless`, the rejects for having no name, which have their own limit.
  | { kind: "reject_rate"; read: number; rejected: number; nameless?: number }
  // The host has too little free disk for the unit. Freeing space lets a later attempt run.
  | { kind: "disk_space"; free_bytes: number; needed_bytes: number }
  // A snapshot failed its checks before the merge (SDD 11.5, "Seed produces suspicious data").
  | { kind: "seed_check"; problems: string[] };

export type FailureClass =
  | { class: "transient"; retry_after: string | null }
  | { class: "permanent"; reason: string };

export const MAX_REJECT_RATE = 0.05;
// A product with no name is a common upstream stub: about 6.4 % of the UK and Irish OFF products in
// October 2026, most with no nutrients either. It is still rejected and recorded, but it counts against
// its own, looser limit, so a normal unit is not quarantined and a broken name field still is.
export const NAMELESS_REASON = "no_name";
export const MAX_NAMELESS_RATE = 0.25;

export function classifyFailure(failure: Failure): FailureClass {
  switch (failure.kind) {
    case "network":
    case "timeout":
    case "size_mismatch":
    case "disk_space":
      return { class: "transient", retry_after: null };
    case "http":
      if (failure.status === 429 || (failure.status >= 500 && failure.status <= 599)) {
        return { class: "transient", retry_after: failure.retry_after ?? null };
      }
      return { class: "permanent", reason: `HTTP ${failure.status}` };
    case "bad_gzip":
      return { class: "permanent", reason: "The file is not valid gzip" };
    case "parse_failure":
      return { class: "permanent", reason: "The file could not be parsed" };
    case "seed_check":
      return { class: "permanent", reason: `The snapshot failed its checks: ${failure.problems.join("; ")}` };
    case "reject_rate": {
      const nameless = failure.nameless ?? 0;
      const split =
        nameless > 0
          ? ` (${nameless} without a name, limit ${MAX_NAMELESS_RATE * 100} %; ${failure.rejected - nameless} for other reasons, limit ${MAX_REJECT_RATE * 100} %)`
          : "";
      return {
        class: "permanent",
        reason: `${failure.rejected} of ${failure.read} records were rejected${split}`,
      };
    }
  }
}

// More than 5 % of the records rejected for other reasons, or more than 25 % rejected for having no
// name, quarantines the unit. `rejected` includes `nameless`. Batches already applied stay applied.
export function rejectRateExceeded(read: number, rejected: number, nameless = 0): boolean {
  return read > 0 && ((rejected - nameless) / read > MAX_REJECT_RATE || nameless / read > MAX_NAMELESS_RATE);
}
