import { sync } from "@macros/shared";
import { and, asc, eq, gt, notInArray, sql } from "drizzle-orm";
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

export interface PlanResult {
  added: number;
  // Gaps recorded by this plan for units discovered after a later unit.
  late: OpenGap[];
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
    // left alone, so planning is idempotent and assigned sequences never change. A new unit listed
    // before a unit the manifest already has was discovered late: inserting it would put it after
    // that unit and move the cursor out of order, so it is recorded as an open gap instead.
    async plan(source: string, specs: readonly UnitSpec[]): Promise<PlanResult> {
      const unique = dedupeSpecs(specs);
      if (unique.length === 0) {
        return { added: 0, late: [] };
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
        const existing = new Set(
          (
            await tx.select({ unitId: syncUnits.unitId }).from(syncUnits).where(eq(syncUnits.source, source))
          ).map((row) => row.unitId),
        );
        const lastKnown = unique.findLastIndex((spec) => existing.has(spec.unit_id));
        const fresh = unique.slice(lastKnown + 1);
        const late = unique
          .slice(0, lastKnown + 1)
          .filter((spec) => !existing.has(spec.unit_id))
          .filter((spec) => !current.openGaps.some((gap) => gap.unit_id === spec.unit_id))
          .map(
            (spec): OpenGap => ({
              from: spec.range_from?.toISOString() ?? null,
              to: spec.range_to?.toISOString() ?? null,
              unit_id: spec.unit_id,
              reason: LATE_UNIT_REASON,
            }),
          );
        if (late.length > 0) {
          await tx
            .update(syncSources)
            .set({ openGaps: [...current.openGaps, ...late], updatedAt: new Date() })
            .where(eq(syncSources.source, source));
        }
        if (fresh.length === 0) {
          return { added: 0, late };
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
        return { added: rows.length, late };
      });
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

    async reject(source: string, unitId: string, rows: readonly RejectRow[]): Promise<void> {
      if (rows.length === 0) {
        return;
      }
      await executor.insert(syncRejects).values(
        rows.map((row) => ({
          source,
          unitId,
          sourceId: row.source_id,
          reason: row.reason,
          detail: row.detail,
          payload: row.payload,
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
    // in one transaction (SDD 11.4). A skipped unit records its range as an open gap.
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
        if (status === "skipped" && finished.rangeFrom && finished.rangeTo) {
          const gap: OpenGap = {
            from: finished.rangeFrom.toISOString(),
            to: finished.rangeTo.toISOString(),
            unit_id: finished.unitId,
          };
          if (!openGaps.some((open) => open.from === gap.from && open.to === gap.to)) {
            openGaps = [...openGaps, gap];
          }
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
