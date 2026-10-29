import { diaryApi } from "../api/diary.ts";
import type { UndoRequest, UndoResult } from "../api/diary-contract.ts";
import { type ToastAction, useDiaryWrite, useToast } from "../lib/writes.tsx";

// The last change, with Undo while the operation can be reversed (SDD 13.2), and Redo after an undo.
// The service undoes an undo like any other operation. The toast stays until the next change or
// until the user dismisses it, so there is no time limit to act.
export function UndoToast() {
  const { toast, dismiss } = useToast();
  const undo = useDiaryWrite<UndoRequest, UndoResult, ToastAction["kind"]>({
    send: diaryApi.undo,
    describe: (_, __, kind) => (kind === "redo" ? "Redone." : "Undone."),
    action: (result, _, kind) => ({
      kind: kind === "redo" ? "undo" : "redo",
      operationId: result.operation_id,
    }),
    toastErrors: true,
  });

  return (
    <div className="toast-region" role="status">
      {toast && (
        <div className={toast.error ? "toast toast--error" : "toast"} key={toast.id}>
          <span className="toast__message">{toast.message}</span>
          {toast.action && (
            <button
              type="button"
              className="toast__action"
              disabled={undo.isPending}
              aria-busy={undo.isPending}
              onClick={() => {
                const { kind, operationId } = toast.action as ToastAction;
                undo.run({ operation_id: operationId }, kind);
              }}
            >
              {toast.action.kind === "redo" ? "Redo" : "Undo"}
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
