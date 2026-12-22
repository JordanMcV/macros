import { type DateError, type ResolvedDate, type Result, resolveDate } from "@macros/shared";
import { retryOnConflict } from "../db/retry.ts";
import { log } from "../log.ts";
import { type DataAccess, dataFor, type Executor, type UserScope } from "../repository/index.ts";
import type { Operation } from "../repository/operations.ts";
import { requestHash } from "./hash.ts";

export type OperationKind = Operation["kind"];

// "rejected" is only for deterministic refusals: the same request would be refused again (unknown
// food, stale version, invalid quantity). It is stored, so a retry with the same key gets the same
// answer. A transient failure (a lost connection, a timeout, a lock error) must throw instead: the
// transaction rolls back, the key stays free, and a retry runs the mutation again. Returning
// "rejected" for one would make every retry replay the failure.
export type MutationOutcome<R> =
  | { status: "applied"; result: R; affected?: string[]; beforeImages?: unknown[] }
  | { status: "rejected"; result: R };

export interface MutationContext {
  tx: Executor;
  data: DataAccess;
  operationId: string;
  resolved: ResolvedDate | null;
}

export interface OperationSpec<R> {
  kind: OperationKind;
  idempotencyKey: string;
  // The request as the client sent it; its canonical hash detects a reused key.
  request: Record<string, unknown>;
  // A write that targets a date resolves it once, from `now` and the profile or explicit zone, and
  // the ledger stores the result, so a retry after midnight returns the same date (SDD 10.5).
  date?: { input: string; timeZone: string };
  now: Date;
  mutate(context: MutationContext): Promise<MutationOutcome<R>>;
}

export interface OperationOutcome<R> {
  operation_id: string;
  status: "applied" | "rejected";
  result: R;
  replayed: boolean;
  resolved_date: string | null;
  resolved_time_zone: string | null;
}

export type LedgerError = DateError | { code: "idempotency_conflict"; operation_id: string; message: string };

// Claims (user, client, idempotency_key) in the mutation's transaction (SDD 13.1). The claim is an
// insert that waits on a concurrent claim of the same key: if that one commits, this call returns its
// stored result; if it rolls back, this call claims the key. A failed mutation rolls the claim back.
export async function runOperation<R>(
  db: Executor,
  scope: UserScope,
  spec: OperationSpec<R>,
): Promise<Result<OperationOutcome<R>, LedgerError>> {
  const logContext = { kind: spec.kind, client: scope.client };
  const hash = requestHash(spec.kind, spec.request);
  let resolved: ResolvedDate | null = null;
  if (spec.date) {
    const date = resolveDate(spec.date.input, spec.now, spec.date.timeZone);
    if (!date.ok) {
      return date;
    }
    resolved = date.value;
  }

  // A catalogue sync locks foods in its own order, so a write can be the victim of a deadlock.
  return retryOnConflict(() =>
    db.transaction(async (tx): Promise<Result<OperationOutcome<R>, LedgerError>> => {
      const data = dataFor(tx, scope);
      const claim = await data.operations.claim({
        kind: spec.kind,
        idempotencyKey: spec.idempotencyKey,
        requestHash: hash,
        resolvedDate: resolved?.date ?? null,
        resolvedTimeZone: resolved?.time_zone ?? null,
        status: "pending",
        result: {},
      });

      if (!claim.claimed) {
        const stored = claim.operation;
        // A pending row exists only inside its own uncommitted transaction.
        if (stored.status === "pending") {
          throw new Error("Found another transaction's pending operation");
        }
        if (stored.requestHash !== hash) {
          log.warn("[Ledger] Idempotency key reused for a different request", {
            ...logContext,
            operation_id: stored.id,
          });
          return {
            ok: false,
            error: {
              code: "idempotency_conflict",
              operation_id: stored.id,
              message:
                "This idempotency_key was used for a different request. Make a new key for a new request.",
            },
          };
        }
        log.info("[Ledger] Replayed a stored operation", { ...logContext, operation_id: stored.id });
        return { ok: true, value: outcomeOf<R>(stored, true) };
      }

      const outcome = await spec.mutate({ tx, data, operationId: claim.operation.id, resolved });
      const completed = await data.operations.complete(claim.operation.id, {
        status: outcome.status,
        result: outcome.result,
        ...(outcome.status === "applied"
          ? { affected: outcome.affected, beforeImages: outcome.beforeImages }
          : {}),
      });
      return { ok: true, value: outcomeOf<R>(completed, false) };
    }),
  );
}

function outcomeOf<R>(operation: Operation, replayed: boolean): OperationOutcome<R> {
  return {
    operation_id: operation.id,
    status: operation.status === "rejected" ? "rejected" : "applied",
    result: operation.result as R,
    replayed,
    resolved_date: operation.resolvedDate,
    resolved_time_zone: operation.resolvedTimeZone,
  };
}
