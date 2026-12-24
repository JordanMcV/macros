import { and, asc, eq, inArray } from "drizzle-orm";
import { supplementDoses, supplements } from "../db/schema.ts";
import { scaleNutrients } from "../supplements/nutrients.ts";
import type { Executor, UserScope } from "./scope.ts";

export type Supplement = typeof supplements.$inferSelect;
export type SupplementDose = typeof supplementDoses.$inferSelect;
export type SupplementValues = Pick<
  Supplement,
  "name" | "brand" | "form" | "doseCount" | "everyDay" | "labelCount" | "nutrients"
>;

export function supplementsFor(executor: Executor, scope: UserScope) {
  const owned = eq(supplements.userId, scope.userId);
  const ownedDose = eq(supplementDoses.userId, scope.userId);
  return {
    list(): Promise<Supplement[]> {
      return executor
        .select()
        .from(supplements)
        .where(owned)
        .orderBy(asc(supplements.createdAt), asc(supplements.id));
    },

    // Creates the supplement or replaces its values. Null when the id is another user's.
    async put(id: string, values: SupplementValues): Promise<Supplement | null> {
      const [row] = await executor
        .insert(supplements)
        .values({ ...values, id, userId: scope.userId })
        .onConflictDoUpdate({
          target: supplements.id,
          set: { ...values, updatedAt: new Date() },
          setWhere: owned,
        })
        .returning();
      return row ?? null;
    },

    // Its doses stay in the diary: each has its own copy of the values.
    async remove(id: string): Promise<void> {
      await executor.delete(supplements).where(and(owned, eq(supplements.id, id)));
    },

    doses(dates: string[]): Promise<SupplementDose[]> {
      return executor
        .select()
        .from(supplementDoses)
        .where(and(ownedDose, inArray(supplementDoses.localDate, dates)))
        .orderBy(asc(supplementDoses.localDate), asc(supplementDoses.createdAt), asc(supplementDoses.id));
    },

    // Logs one dose of each supplement on the date. A supplement already taken that day keeps its
    // dose. False, with nothing logged, when a supplement does not exist.
    take(ids: string[], localDate: string, takenAt: Date | null): Promise<boolean> {
      return executor.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(supplements)
          .where(and(owned, inArray(supplements.id, ids)))
          .for("share");
        if (rows.length !== new Set(ids).size) return false;
        await tx
          .insert(supplementDoses)
          .values(
            rows.map((row) => ({
              userId: scope.userId,
              supplementId: row.id,
              localDate,
              takenAt,
              name: row.name,
              form: row.form,
              doseCount: row.doseCount,
              nutrients: scaleNutrients(row.nutrients, row.doseCount, row.labelCount),
            })),
          )
          .onConflictDoNothing({ target: [supplementDoses.supplementId, supplementDoses.localDate] });
        return true;
      });
    },

    async untake(doseIds: string[], localDate: string): Promise<void> {
      await executor
        .delete(supplementDoses)
        .where(
          and(ownedDose, eq(supplementDoses.localDate, localDate), inArray(supplementDoses.id, doseIds)),
        );
    },
  };
}
