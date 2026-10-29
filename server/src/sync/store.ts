import { sync } from "@macros/shared";
import { and, asc, eq, gt, notInArray, sql } from "drizzle-orm";
import { syncRejects, syncSources, syncUnits } from "../db/schema.ts";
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

    // Appends units in the order given, after the highest seq. A unit already in the manifest is left
    // alone (ON CONFLICT DO NOTHING), so planning is idempotent. Returns how many were added.
    async plan(source: string, specs: readonly UnitSpec[]): Promise<number> {
      if (specs.length === 0) {
        return 0;
      }
      return executor.transaction(async (tx) => {
        const existing = new Set(
          (
            await tx.select({ unitId: syncUnits.unitId }).from(syncUnits).where(eq(syncUnits.source, source))
          ).map((row) => row.unitId),
        );
        const fresh = specs.filter((spec) => !existing.has(spec.unit_id));
        if (fresh.length === 0) {
          return 0;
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
          .onConflictDoNothing()
          .returning({ id: syncUnits.id });
        return rows.length;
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

    // A new attempt starts from zero counts; a replay of the unit is safe (SDD N3).
    async resetCounts(unit: Pick<SyncUnit, "id">): Promise<void> {
      await executor
        .update(syncUnits)
        .set({ readCount: 0, insertedCount: 0, updatedCount: 0, unchangedCount: 0, rejectedCount: 0 })
        .where(eq(syncUnits.id, unit.id));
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
          const gap = {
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
