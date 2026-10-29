import { and, eq, isNull, sql } from "drizzle-orm";
import { operations } from "../db/schema.ts";
import type { Executor, UserScope } from "./scope.ts";

export type Operation = typeof operations.$inferSelect;
export type OperationInput = Omit<
  typeof operations.$inferInsert,
  "id" | "userId" | "client" | "grantId" | "createdAt" | "undoneBy"
>;

// Undo may use an operation's before-images for this long after its created_at. Nothing clears them;
// the check is the expiry (SDD 10.1, H04).
export const UNDO_WINDOW_DAYS = 7;

export function operationsFor(executor: Executor, scope: UserScope) {
  const owned = eq(operations.userId, scope.userId);
  return {
    async get(id: string): Promise<Operation | null> {
      const [row] = await executor
        .select()
        .from(operations)
        .where(and(eq(operations.id, id), owned));
      return row ?? null;
    },

    // Keys are per user and client: the same key from another client is a different request.
    async findByKey(idempotencyKey: string): Promise<Operation | null> {
      const [row] = await executor
        .select()
        .from(operations)
        .where(
          and(owned, eq(operations.client, scope.client), eq(operations.idempotencyKey, idempotencyKey)),
        );
      return row ?? null;
    },

    // Claims the key. Run it in the mutation's transaction, so a failed mutation releases the key.
    // When the key is taken, returns the stored operation instead.
    async claim(
      input: OperationInput,
    ): Promise<{ claimed: true; operation: Operation } | { claimed: false; operation: Operation }> {
      const [row] = await executor
        .insert(operations)
        .values({ ...input, userId: scope.userId, client: scope.client, grantId: scope.grantId })
        .onConflictDoNothing({ target: [operations.userId, operations.client, operations.idempotencyKey] })
        .returning();
      if (row) {
        return { claimed: true, operation: row };
      }
      const existing = await this.findByKey(input.idempotencyKey);
      if (!existing) {
        throw new Error("Idempotency key conflict without a stored operation");
      }
      return { claimed: false, operation: existing };
    },

    // Whether the operation is inside the undo window, by the database clock (now() is the
    // transaction start), so a skewed app clock cannot widen it. False for another user's operation.
    async withinUndoWindow(id: string): Promise<boolean> {
      const [row] = await executor
        .select({
          within: sql<boolean>`${operations.createdAt} >= now() - make_interval(days => ${UNDO_WINDOW_DAYS})`,
        })
        .from(operations)
        .where(and(eq(operations.id, id), owned));
      return row?.within === true;
    },

    // Records the mutation's outcome on a claimed operation, in the same transaction.
    async complete(
      id: string,
      outcome: Pick<Operation, "status" | "result"> & Partial<Pick<Operation, "affected" | "beforeImages">>,
    ): Promise<Operation> {
      const [row] = await executor
        .update(operations)
        .set({
          status: outcome.status,
          result: outcome.result,
          affected: outcome.affected ?? [],
          beforeImages: outcome.beforeImages ?? [],
        })
        .where(and(eq(operations.id, id), owned))
        .returning();
      if (!row) {
        throw new Error("Completed an operation that is not the user's");
      }
      return row;
    },

    // Records the undo once. Returns false when the operation is not the user's or was already undone.
    async markUndone(id: string, undoneBy: string): Promise<boolean> {
      const rows = await executor
        .update(operations)
        .set({ undoneBy })
        .where(and(eq(operations.id, id), owned, isNull(operations.undoneBy)))
        .returning({ id: operations.id });
      return rows.length === 1;
    },
  };
}
