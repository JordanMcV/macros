import { sync } from "@macros/shared";
import { and, asc, desc, eq, gt, notInArray, sql } from "drizzle-orm";
import { type OpenGap, syncRejects, syncSources, syncUnits } from "../db/schema.ts";
import type { Executor } from "../repository/index.ts";

export type SyncSource = typeof syncSources.$inferSelect;
export type SyncUnit = typeof syncUnits.$inferSelect;
export type UnitStatus = SyncUnit["status"];

// A unit as a source adapter plans it. The cursor is the source position once the unit is applied.
export interface UnitSpec {
  unit_id: string;
  cursor: string;
  url?: string | null;
  size?: number | null;
  etag?: string | null;
  range_from?: Date | null;
  range_to?: Date | null;
}

export type { OpenGap };

export const LATE_UNIT_REASON = "Discovered after a later unit; not applied";

// The adapter listed one unit id twice with different contents. A plan is deterministic, so this is an
// adapter fault, and nothing from that plan is stored.
export class PlanConflict extends Error {}

const specKey = (spec: UnitSpec) =>
  JSON.stringify([
    spec.cursor,
    spec.url ?? null,
    spec.size ?? null,
    spec.etag ?? null,
    spec.range_from?.toISOString() ?? null,
    spec.range_to?.toISOString() ?? null,
  ]);

// Keeps the first of identical repeats, so each unit takes exactly one sequence number.
export function dedupeSpecs(specs: readonly UnitSpec[]): UnitSpec[] {
  const seen = new Map<string, string>();
  const unique: UnitSpec[] = [];
  for (const spec of specs) {
    const key = specKey(spec);
    const previous = seen.get(spec.unit_id);
    if (previous === undefined) {
      seen.set(spec.unit_id, key);
      unique.push(spec);
    } else if (previous !== key) {
      throw new PlanConflict(`The plan lists unit ${spec.unit_id} twice with different contents`);
    }
  }
  return unique;
}

const NUL = String.fromCharCode(0);

// Also well formed: Postgres refuses a lone surrogate in json and jsonb.
function textWithoutNul(value: string): string {
  return value.replaceAll(NUL, "").toWellFormed();
}

// Works on the JSON form of the payload, so keys and string values are both covered.
function jsonWithoutNul(value: unknown): unknown {
  if (typeof value === "string") {
    return textWithoutNul(value);
  }
  if (Array.isArray(value)) {
    return value.map(jsonWithoutNul);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [textWithoutNul(key), jsonWithoutNul(item)]),
    );
  }
  return value;
}

// Time after the cursor that no unit covers, as the adapter's planner finds it.
export interface GapSpec {
  from: Date;
  to: Date;
}

export const UNCOVERED_REASON = "No unit covers this time; a re-seed closes it";

// The entries to add for a new gap: the parts of its range that no open gap holds yet, whatever
// recorded that gap (a plan, a late unit, a skip). A part that is the whole range keeps the gap's id;
// a smaller part is named by its own range. A gap without a range is added once per id.
// `repairedUntil` is the time an applied snapshot covers: a gap before it was repaired already.
export function newGapEntries(
  open: readonly OpenGap[],
  gap: OpenGap,
  repairedUntil: Date | null = null,
): OpenGap[] {
  if (open.some((known) => known.unit_id === gap.unit_id)) {
    return [];
  }
  if (gap.from === null || gap.to === null) {
    return [gap];
  }
  const held = open
    .flatMap((known) =>
      known.from === null || known.to === null
        ? []
        : [[Date.parse(known.from), Date.parse(known.to)] as const],
    )
    .concat(repairedUntil ? [[Number.NEGATIVE_INFINITY, repairedUntil.getTime()] as const] : [])
    .sort((a, b) => a[0] - b[0]);
  const start = Date.parse(gap.from);
  const end = Date.parse(gap.to);
  const pieces: Array<[number, number]> = [];
  let from = start;
  for (const [heldFrom, heldTo] of held) {
    if (heldTo <= from || heldFrom >= end) {
      continue;
    }
    if (heldFrom > from) {
      pieces.push([from, heldFrom]);
    }
    from = Math.max(from, heldTo);
  }
  if (from < end) {
    pieces.push([from, end]);
  }
  return pieces.map(([pieceFrom, pieceTo]) => {
    const whole = pieceFrom === start && pieceTo === end;
    const iso = [new Date(pieceFrom).toISOString(), new Date(pieceTo).toISOString()] as const;
    return { ...gap, from: iso[0], to: iso[1], unit_id: whole ? gap.unit_id : `gap-${iso[0]}-${iso[1]}` };
  });
}

export interface PlanResult {
  added: number;
  // Gaps recorded by this plan for units discovered after a later unit.
  late: OpenGap[];
  // Gaps recorded by this plan for time no unit covers.
  gaps: OpenGap[];
}

export interface RejectRow {
  source_id: string | null;
  reason: string;
  detail: string | null;
  payload: unknown;
}

export interface UnitCounts {
  read: number;
  inserted: number;
  updated: number;
  unchanged: number;
  rejected: number;
}

const TERMINAL: UnitStatus[] = ["applied", "skipped"];

// Manifest access for the sync worker (SDD 11.4). The worker is not a user, so nothing here is
// user-scoped; every call names its source.
export function syncStoreFor(executor: Executor) {
  return {
    async ensureSource(source: string): Promise<SyncSource> {
      await executor.insert(syncSources).values({ source }).onConflictDoNothing();
      const [row] = await executor.select().from(syncSources).where(eq(syncSources.source, source));
      if (!row) {
        throw new Error(`Sync source ${source} is missing`);
      }
      return row;
    },

    async sources(): Promise<SyncSource[]> {
      return executor.select().from(syncSources).orderBy(asc(syncSources.source));
    },

    async units(source: string): Promise<SyncUnit[]> {
      return executor
        .select()
        .from(syncUnits)
        .where(eq(syncUnits.source, source))
        .orderBy(asc(syncUnits.seq));
    },

    async source(source: string): Promise<SyncSource | null> {
      const [row] = await executor.select().from(syncSources).where(eq(syncSources.source, source));
      return row ?? null;
    },

    // Appends new units in the order given, after the highest seq. A unit already in the manifest is
    // left alone, so planning is idempotent and assigned sequences never change. A new unit that sorts
    // before a unit the manifest already has was discovered late: inserting it would put it after
    // that unit and move the cursor out of order, so it is recorded as an open gap instead. A unit is
    // late when the listing puts it before a stored unit, or when its range starts before the latest
    // stored or accepted range. A unit already recorded as a gap is never inserted.
    // `repairedUntil` is the latest snapshot time applied for the source: late units and uncovered
    // time before it are no gap, because that snapshot already holds them.
    async plan(
      source: string,
      specs: readonly UnitSpec[],
      uncovered: readonly GapSpec[] = [],
      repairedUntil: Date | null = null,
    ): Promise<PlanResult> {
      const unique = dedupeSpecs(specs);
      if (unique.length === 0 && uncovered.length === 0) {
        return { added: 0, late: [], gaps: [] };
      }
      return executor.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(syncSources)
          .where(eq(syncSources.source, source))
          .for("update");
        if (!current) {
          throw new Error(`Sync source ${source} is missing`);
        }
        const stored = await tx
          .select({ unitId: syncUnits.unitId, rangeFrom: syncUnits.rangeFrom })
          .from(syncUnits)
          .where(eq(syncUnits.source, source));
        const existing = new Set(stored.map((row) => row.unitId));
        const gapped = new Set(current.openGaps.map((gap) => gap.unit_id));
        let bound = Math.max(-Infinity, ...stored.map((row) => row.rangeFrom?.getTime() ?? -Infinity));
        const lastKnown = unique.findLastIndex((spec) => existing.has(spec.unit_id));
        const fresh: UnitSpec[] = [];
        const late: OpenGap[] = [];
        for (const [index, spec] of unique.entries()) {
          if (existing.has(spec.unit_id) || gapped.has(spec.unit_id)) {
            continue;
          }
          const start = spec.range_from?.getTime();
          if (index < lastKnown || (start !== undefined && start < bound)) {
            late.push(
              ...newGapEntries(
                [...current.openGaps, ...late],
                {
                  from: spec.range_from?.toISOString() ?? null,
                  to: spec.range_to?.toISOString() ?? null,
                  unit_id: spec.unit_id,
                  reason: LATE_UNIT_REASON,
                },
                repairedUntil,
              ),
            );
            continue;
          }
          fresh.push(spec);
          bound = Math.max(bound, start ?? -Infinity);
        }
        const gaps: OpenGap[] = [];
        for (const gap of uncovered) {
          gaps.push(
            ...newGapEntries(
              [...current.openGaps, ...late, ...gaps],
              {
                from: gap.from.toISOString(),
                to: gap.to.toISOString(),
                unit_id: `gap-${gap.from.toISOString()}-${gap.to.toISOString()}`,
                reason: UNCOVERED_REASON,
              },
              repairedUntil,
            ),
          );
        }
        if (late.length > 0 || gaps.length > 0) {
          await tx
            .update(syncSources)
            .set({ openGaps: [...current.openGaps, ...late, ...gaps], updatedAt: new Date() })
            .where(eq(syncSources.source, source));
        }
        if (fresh.length === 0) {
          return { added: 0, late, gaps };
        }
        const [{ max } = { max: 0 }] = await tx
          .select({ max: sql<number>`coalesce(max(${syncUnits.seq}), 0)` })
          .from(syncUnits)
          .where(eq(syncUnits.source, source));
        const rows = await tx
          .insert(syncUnits)
          .values(
            fresh.map((spec, index) => ({
              source,
              unitId: spec.unit_id,
              seq: Number(max) + index + 1,
              cursor: spec.cursor,
              url: spec.url ?? null,
              size: spec.size ?? null,
              etag: spec.etag ?? null,
              rangeFrom: spec.range_from ?? null,
              rangeTo: spec.range_to ?? null,
            })),
          )
          .returning({ id: syncUnits.id });
        return { added: rows.length, late, gaps };
      });
    },

    // The unit with the highest seq, whatever its status.
    async lastUnit(source: string): Promise<SyncUnit | null> {
      const [row] = await executor
        .select()
        .from(syncUnits)
        .where(eq(syncUnits.source, source))
        .orderBy(desc(syncUnits.seq))
        .limit(1);
      return row ?? null;
    },

    // The lowest unit that is not terminal, or null when the manifest is done.
    async head(source: string): Promise<SyncUnit | null> {
      const [row] = await executor
        .select()
        .from(syncUnits)
        .where(and(eq(syncUnits.source, source), notInArray(syncUnits.status, TERMINAL)))
        .orderBy(asc(syncUnits.seq))
        .limit(1);
      return row ?? null;
    },

    async unit(source: string, unitId: string): Promise<SyncUnit | null> {
      const [row] = await executor
        .select()
        .from(syncUnits)
        .where(and(eq(syncUnits.source, source), eq(syncUnits.unitId, unitId)));
      return row ?? null;
    },

    async setStatus(
      unit: Pick<SyncUnit, "id">,
      status: "pending" | "running",
      fields: Partial<Pick<SyncUnit, "attempts" | "nextAllowedAt" | "lastError">> = {},
    ): Promise<void> {
      await executor
        .update(syncUnits)
        .set({ status, ...fields, updatedAt: new Date() })
        .where(eq(syncUnits.id, unit.id));
    },

    // Marks the unit running for a new attempt, which starts from zero counts and no rejects. A
    // replay rewrites both, so they describe the last attempt only (SDD N3).
    async startAttempt(unit: Pick<SyncUnit, "id" | "source" | "unitId">): Promise<void> {
      await executor.transaction(async (tx) => {
        await tx
          .update(syncUnits)
          .set({
            status: "running",
            readCount: 0,
            insertedCount: 0,
            updatedCount: 0,
            unchangedCount: 0,
            rejectedCount: 0,
            updatedAt: new Date(),
          })
          .where(eq(syncUnits.id, unit.id));
        await tx
          .delete(syncRejects)
          .where(and(eq(syncRejects.source, unit.source), eq(syncRejects.unitId, unit.unitId)));
      });
    },

    async addCounts(unit: Pick<SyncUnit, "id">, counts: UnitCounts): Promise<void> {
      await executor
        .update(syncUnits)
        .set({
          readCount: sql`${syncUnits.readCount} + ${counts.read}`,
          insertedCount: sql`${syncUnits.insertedCount} + ${counts.inserted}`,
          updatedCount: sql`${syncUnits.updatedCount} + ${counts.updated}`,
          unchangedCount: sql`${syncUnits.unchangedCount} + ${counts.unchanged}`,
          rejectedCount: sql`${syncUnits.rejectedCount} + ${counts.rejected}`,
          updatedAt: new Date(),
        })
        .where(eq(syncUnits.id, unit.id));
    },

    // The raw payload is kept for diagnosis. Postgres refuses U+0000 in text and in jsonb, and a
    // rejected record may hold one, so it is removed here rather than failing the whole batch.
    async reject(source: string, unitId: string, rows: readonly RejectRow[]): Promise<void> {
      if (rows.length === 0) {
        return;
      }
      await executor.insert(syncRejects).values(
        rows.map((row) => ({
          source,
          unitId,
          sourceId: row.source_id === null ? null : textWithoutNul(row.source_id),
          reason: textWithoutNul(row.reason),
          detail: row.detail === null ? null : textWithoutNul(row.detail),
          payload: jsonWithoutNul(JSON.parse(JSON.stringify(row.payload ?? null))),
        })),
      );
    },

    async setBreaker(
      source: string,
      breaker: Pick<SyncSource, "consecutiveFailures" | "nextAllowedAt">,
    ): Promise<void> {
      await executor
        .update(syncSources)
        .set({ ...breaker, updatedAt: new Date() })
        .where(eq(syncSources.source, source));
    },

    // Counts one attempt for the source breaker (SDD 11.5), from the locked row. Run it in the same
    // transaction as the unit outcome, so a crash cannot keep one without the other. `opened` is true
    // only on the attempt that opens the breaker, which is the one that alerts.
    async countAttempt(
      source: string,
      succeeded: boolean,
      now: Date,
    ): Promise<{ source: SyncSource; opened: boolean }> {
      return executor.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(syncSources)
          .where(eq(syncSources.source, source))
          .for("update");
        if (!current) {
          throw new Error(`Sync source ${source} is missing`);
        }
        const next = sync.sourceAfterAttempt({
          breaker: {
            consecutive_failures: current.consecutiveFailures,
            next_allowed_at: current.nextAllowedAt,
          },
          succeeded,
          now,
        });
        if (
          next.consecutive_failures === current.consecutiveFailures &&
          next.next_allowed_at?.getTime() === current.nextAllowedAt?.getTime()
        ) {
          return { source: current, opened: false };
        }
        const [updated] = await tx
          .update(syncSources)
          .set({
            consecutiveFailures: next.consecutive_failures,
            nextAllowedAt: next.next_allowed_at,
            updatedAt: new Date(),
          })
          .where(eq(syncSources.source, source))
          .returning();
        return { source: updated ?? current, opened: next.alert };
      });
    },

    // A snapshot applied at `snapshotAt` closes every open gap that ends before it (SDD 11.3). A gap
    // without a time range stays open. Returns the gaps it closed.
    async closeGaps(source: string, snapshotAt: Date): Promise<OpenGap[]> {
      return executor.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(syncSources)
          .where(eq(syncSources.source, source))
          .for("update");
        const closed = (current?.openGaps ?? []).filter(
          (gap) => gap.to !== null && new Date(gap.to).getTime() < snapshotAt.getTime(),
        );
        if (closed.length > 0) {
          await tx
            .update(syncSources)
            .set({
              openGaps: current?.openGaps.filter((gap) => !closed.includes(gap)),
              updatedAt: new Date(),
            })
            .where(eq(syncSources.source, source));
        }
        return closed;
      });
    },

    async setFreshness(
      source: string,
      freshness: Pick<SyncSource, "newestUpstreamAt" | "staleSince">,
    ): Promise<void> {
      await executor
        .update(syncSources)
        .set({ ...freshness, updatedAt: new Date() })
        .where(eq(syncSources.source, source));
    },

    // Marks the unit terminal or quarantined, and moves the cursor across contiguous terminal units,
    // in one transaction (SDD 11.4). A skipped unit records an open gap with its range, which may be
    // empty, and its reason.
    async finish(
      unit: Pick<SyncUnit, "id" | "source">,
      status: "applied" | "skipped" | "quarantined",
      fields: Partial<Pick<SyncUnit, "lastError" | "attempts">> = {},
    ): Promise<SyncSource> {
      return executor.transaction(async (tx) => {
        const [finished] = await tx
          .update(syncUnits)
          .set({
            status,
            ...fields,
            appliedAt: status === "applied" ? new Date() : null,
            nextAllowedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(syncUnits.id, unit.id))
          .returning();
        if (!finished) {
          throw new Error("Finished a unit that does not exist");
        }
        const [current] = await tx
          .select()
          .from(syncSources)
          .where(eq(syncSources.source, finished.source))
          .for("update");
        if (!current) {
          throw new Error(`Sync source ${finished.source} is missing`);
        }
        const later = await tx
          .select({ seq: syncUnits.seq, status: syncUnits.status, cursor: syncUnits.cursor })
          .from(syncUnits)
          .where(and(eq(syncUnits.source, finished.source), gt(syncUnits.seq, current.cursorSeq)))
          .orderBy(asc(syncUnits.seq));
        const position = sync.advanceCursor(later, { seq: current.cursorSeq, cursor: current.cursor });
        let openGaps = current.openGaps;
        if (status === "skipped") {
          openGaps = [
            ...openGaps,
            ...newGapEntries(openGaps, {
              from: finished.rangeFrom?.toISOString() ?? null,
              to: finished.rangeTo?.toISOString() ?? null,
              unit_id: finished.unitId,
              ...(finished.lastError ? { reason: finished.lastError } : {}),
            }),
          ];
        }
        const [updated] = await tx
          .update(syncSources)
          .set({
            cursor: position.cursor,
            cursorSeq: position.seq,
            openGaps,
            ...(status === "applied" ? { lastSuccessAt: new Date() } : {}),
            updatedAt: new Date(),
          })
          .where(eq(syncSources.source, finished.source))
          .returning();
        return updated ?? current;
      });
    },
  };
}

export type SyncStore = ReturnType<typeof syncStoreFor>;
