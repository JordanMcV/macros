import { diaryApi } from "../api/diary.ts";
import type { UndoResult } from "../api/diary-contract.ts";
import { useDiaryWrite, useToast, writeError } from "../lib/writes.tsx";

// The last change, with Undo while the operation can be reversed (SDD 13.2). It stays until the next
// change or until the user dismisses it, so there is no time limit to act.
export function UndoToast() {
  const { toast, show, dismiss } = useToast();
  const undo = useDiaryWrite<string, UndoResult>({
    send: (operationId, key) => diaryApi.undo({ idempotency_key: key, operation_id: operationId }),
    describe: () => "Undone.",
    undoable: false,
    onError: (error) => show({ message: writeError(error), error: true }),
  });

  return (
    <div className="toast-region" role="status">
      {toast && (
        <div className={toast.error ? "toast toast--error" : "toast"} key={toast.id}>
          <span className="toast__message">{toast.message}</span>
          {toast.operationId && (
            <button
              type="button"
              className="toast__action"
              disabled={undo.isPending}
              aria-busy={undo.isPending}
              onClick={() => undo.run(toast.operationId as string)}
            >
              Undo
            </button>
          )}
          <button type="button" className="toast__action toast__action--muted" onClick={dismiss}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
