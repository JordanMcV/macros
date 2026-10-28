export type UnitStatus = "pending" | "running" | "applied" | "quarantined" | "skipped";

export interface UnitState {
  seq: number;
  status: UnitStatus;
  next_allowed_at: Date | null;
}

export type HeadDecision =
  | { action: "idle" }
  | { action: "run"; seq: number; reset_from_running: boolean }
  | { action: "wait"; seq: number; reason: "quarantined" }
  | { action: "wait"; seq: number; reason: "backoff"; until: Date };

export function isTerminal(status: UnitStatus): boolean {
  return status === "applied" || status === "skipped";
}

// The head is the lowest seq that is not terminal (SDD 11.4). The worker decides on the head alone and
// never looks past one that is quarantined or backing off. A head found running was abandoned by a
// crash, because the source lock means no other worker owns it, so it is reset to pending and run.
export function selectHead(units: readonly UnitState[], now: Date): HeadDecision {
  const head = [...units].sort((a, b) => a.seq - b.seq).find((unit) => !isTerminal(unit.status));
  if (!head) {
    return { action: "idle" };
  }
  if (head.status === "quarantined") {
    return { action: "wait", seq: head.seq, reason: "quarantined" };
  }
  if (head.next_allowed_at !== null && head.next_allowed_at.getTime() > now.getTime()) {
    return { action: "wait", seq: head.seq, reason: "backoff", until: head.next_allowed_at };
  }
  return { action: "run", seq: head.seq, reset_from_running: head.status === "running" };
}

// The cursor moves only across contiguous terminal units, in seq order with no missing seq, starting
// from the lowest seq given. It returns the cursor of the last such unit, or the current cursor.
export function advanceCursor<C>(
  units: ReadonlyArray<{ seq: number; status: UnitStatus; cursor: C }>,
  current: C,
): C {
  let cursor = current;
  let previous: number | null = null;
  for (const unit of [...units].sort((a, b) => a.seq - b.seq)) {
    if (!isTerminal(unit.status) || (previous !== null && unit.seq !== previous + 1)) {
      break;
    }
    cursor = unit.cursor;
    previous = unit.seq;
  }
  return cursor;
}

export interface Gap {
  from: Date;
  to: Date;
}

// An admin skip lets the cursor pass and records the unit's time range as an open gap.
export function addGap(gaps: readonly Gap[], gap: Gap): Gap[] {
  if (gap.to.getTime() < gap.from.getTime()) {
    throw new RangeError("A gap must not end before it starts");
  }
  const exists = gaps.some(
    (open) => open.from.getTime() === gap.from.getTime() && open.to.getTime() === gap.to.getTime(),
  );
  return exists ? [...gaps] : [...gaps, gap];
}

// A re-seed closes a gap only when its snapshot time is after the end of the gap.
export function closeGaps(gaps: readonly Gap[], snapshotAt: Date): { open: Gap[]; closed: Gap[] } {
  const closed = gaps.filter((gap) => snapshotAt.getTime() > gap.to.getTime());
  return { open: gaps.filter((gap) => !closed.includes(gap)), closed };
}
