import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import { isApiError } from "../api/http.ts";
import { newIdempotencyKey } from "./diary.ts";
import { describeError } from "./errors.ts";

export interface Toast {
  id: number;
  message: string;
  // Set when the change can be undone: the operation the Undo button reverses.
  operationId?: string;
  error?: boolean;
}

interface ToastState {
  toast: Toast | null;
  show: (toast: Omit<Toast, "id">) => void;
  dismiss: () => void;
}

const ToastContext = createContext<ToastState | null>(null);

// Holds the last change's message across navigation, so the day view can offer Undo after Add food.
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<Toast | null>(null);
  const show = useCallback((next: Omit<Toast, "id">) => setToast({ ...next, id: Date.now() }), []);
  const dismiss = useCallback(() => setToast(null), []);
  const value = useMemo(() => ({ toast, show, dismiss }), [toast, show, dismiss]);
  return <ToastContext.Provider value={value}>{children}</ToastContext.Provider>;
}

export function useToast() {
  const state = useContext(ToastContext);
  if (!state) throw new Error("useToast needs a ToastProvider");
  return state;
}

// Errors that the same request may fix on a second try. The key makes the retry safe.
const retryable = (error: unknown) => isApiError(error, 0) || isApiError(error, 503);

interface DiaryWriteOptions<V, R> {
  send: (vars: V, idempotencyKey: string) => Promise<R>;
  // The toast text. Null shows no toast.
  describe: (result: R, vars: V) => string | null;
  undoable?: boolean;
  onSuccess?: (result: R, vars: V) => void;
  onError?: (error: unknown) => void;
}

// A diary write: one idempotency key per user action, kept for the automatic retry, then fresh
// diary data and a toast with Undo for undoable operations.
export function useDiaryWrite<V, R extends { operation_id: string }>({
  send,
  describe,
  undoable = true,
  onSuccess,
  onError,
}: DiaryWriteOptions<V, R>) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const mutation = useMutation({
    mutationFn: ({ vars, key }: { vars: V; key: string }) => send(vars, key),
    retry: (failures, error) => failures < 1 && retryable(error),
    onError,
    onSuccess: async (result, { vars }) => {
      const message = describe(result, vars);
      if (message) toast.show({ message, operationId: undoable ? result.operation_id : undefined });
      onSuccess?.(result, vars);
      await Promise.all(
        [["diary"], ["reports"], ["foods", "recent"], ["foods", "frequent"]].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      );
    },
  });
  const { mutate } = mutation;
  const run = useCallback((vars: V) => mutate({ vars, key: newIdempotencyKey() }), [mutate]);
  return { ...mutation, run };
}

export const writeError = (error: unknown) =>
  describeError(error, {
    version_conflict: "Someone changed this entry meanwhile. The day now shows the latest version.",
    undo_conflict: "An entry changed after this change, so it cannot be undone.",
    undo_expired: "Changes older than 7 days cannot be undone.",
    not_undoable: "This change cannot be undone.",
    no_conversion: "This food has no serving or density for that unit. Choose another serving.",
    unknown_serving: "That serving no longer exists. Choose another serving.",
    above_limit: "That amount is too large.",
    idempotency_conflict: "This change was already sent with different values. Try again.",
    invalid_request: "Check the values and try again.",
  });
