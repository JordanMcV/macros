import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useRef, useState } from "react";
import { isApiError } from "../api/http.ts";
import { newIdempotencyKey } from "./diary.ts";
import { describeError } from "./errors.ts";

// Undo reverses the operation. Redo reverses the undo, which is itself an operation.
export interface ToastAction {
  kind: "undo" | "redo";
  operationId: string;
}

export interface ToastContent {
  message: string;
  action?: ToastAction;
  error?: boolean;
}

export interface Toast extends ToastContent {
  id: number;
}

interface ToastState {
  toast: Toast | null;
  // Each change takes a ticket when it starts. Only the newest ticket may set the toast, so a slow
  // response never replaces the toast of a change the user made after it.
  ticket: () => number;
  show: (content: ToastContent, ticket: number) => void;
  dismiss: () => void;
}

const ToastContext = createContext<ToastState | null>(null);

// Holds the last change's message across navigation, so the day view can offer Undo after Add food.
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<Toast | null>(null);
  const latest = useRef(0);
  const ticket = useCallback(() => ++latest.current, []);
  const show = useCallback((content: ToastContent, from: number) => {
    if (from === latest.current) setToast({ ...content, id: from });
  }, []);
  const dismiss = useCallback(() => setToast(null), []);
  const value = useMemo(() => ({ toast, ticket, show, dismiss }), [toast, ticket, show, dismiss]);
  return <ToastContext.Provider value={value}>{children}</ToastContext.Provider>;
}

export function useToast() {
  const state = useContext(ToastContext);
  if (!state) throw new Error("useToast needs a ToastProvider");
  return state;
}

// Errors that the same request may fix on a second try. The key makes the retry safe.
const retryable = (error: unknown) => isApiError(error, 0) || isApiError(error, 503);

// Answers that mean the day changed elsewhere. The page reloads it, so the user acts on fresh data.
const STALE_CODES = new Set(["version_conflict", "undo_conflict", "already_undone"]);

// A failure without a refusal from the app: the write may have committed, so the page reloads the day.
export const ambiguousFailure = (error: unknown) =>
  !isApiError(error) || error.status === 0 || error.status >= 500;

type Keyed = { idempotency_key: string };

interface DiaryWriteOptions<B extends Keyed, R, M> {
  send: (body: B) => Promise<R>;
  // The toast text. Null shows no toast.
  describe: (result: R, body: B, meta: M) => string | null;
  // The toast button. Defaults to Undo of the operation, or none when undoable is false.
  action?: (result: R, body: B, meta: M) => ToastAction | undefined;
  undoable?: boolean;
  onSuccess?: (result: R, body: B) => void;
  onError?: (error: unknown, body: B) => void;
  // Show the error in the toast instead of next to the form.
  toastErrors?: boolean;
}

interface Variables<B, M> {
  body: B;
  meta: M;
  ticket: number;
}

// A diary write. run() snapshots the whole request with a new idempotency key when the user acts;
// the automatic retry resends that snapshot exactly, whatever the form shows by then.
export function useDiaryWrite<B extends Keyed, R extends { operation_id: string }, M = undefined>({
  send,
  describe,
  action,
  undoable = true,
  onSuccess,
  onError,
  toastErrors = false,
}: DiaryWriteOptions<B, R, M>) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const mutation = useMutation({
    mutationFn: ({ body }: Variables<B, M>) => send(body),
    retry: (failures, error) => failures < 1 && retryable(error),
    onError: async (error, { body, ticket }) => {
      if (toastErrors) toast.show({ message: writeError(error), error: true }, ticket);
      onError?.(error, body);
      if (ambiguousFailure(error) || (isApiError(error) && STALE_CODES.has(error.code))) {
        await queryClient.invalidateQueries({ queryKey: ["diary"] });
      }
    },
    onSuccess: async (result, { body, meta, ticket }) => {
      const message = describe(result, body, meta);
      if (message) {
        const button = action
          ? action(result, body, meta)
          : undoable
            ? { kind: "undo" as const, operationId: result.operation_id }
            : undefined;
        toast.show({ message, action: button }, ticket);
      }
      onSuccess?.(result, body);
      await Promise.all(
        [["diary"], ["reports"], ["foods", "recent"], ["foods", "frequent"], ["foods", "pairings"]].map(
          (queryKey) => queryClient.invalidateQueries({ queryKey }),
        ),
      );
    },
  });
  const { mutate } = mutation;
  const { ticket } = toast;
  const run = useCallback(
    (body: Omit<B, "idempotency_key">, ...meta: M extends undefined ? [] : [M]) =>
      mutate({
        body: Object.freeze({ ...body, idempotency_key: newIdempotencyKey() }) as B,
        meta: meta[0] as M,
        ticket: ticket(),
      }),
    [mutate, ticket],
  );
  return { ...mutation, run };
}

// The error codes of the diary service (server/src/diary and server/src/foods on m2/diary), the
// ledger, and the shared quantity and date checks.
export const writeError = (error: unknown) =>
  describeError(error, {
    invalid_request: "Check the values and try again.",
    invalid_date: "That date is not valid.",
    invalid_time_zone: "That time zone is not valid.",
    invalid_shape: "Give one amount: grams, millilitres, or a serving count.",
    not_finite: "Enter a number.",
    not_positive: "Enter an amount above 0.",
    above_limit: "That amount is too large.",
    unknown_serving: "That serving no longer exists. Choose another serving.",
    no_conversion: "This food has no serving or density for that unit. Choose another serving.",
    conflicting_density: "This food's servings disagree on its density. Log it in its own unit.",
    invalid_conversion: "That amount cannot be converted for this food.",
    not_rescalable: "This entry has no amount to change, because it was quick added.",
    not_quick_add: "Only a quick add has values to change here. Change the amount instead.",
    not_found: "This entry no longer exists. The day now shows the latest data.",
    food_not_found: "This food is no longer available. Search for it again.",
    version_conflict: "Someone changed this entry meanwhile. The editor now shows the latest version.",
    undo_conflict: "An entry changed after this change, so it cannot be undone.",
    undo_expired: "Changes older than 7 days cannot be undone.",
    not_undoable: "This change cannot be undone.",
    already_undone: "This change was already undone.",
    idempotency_conflict: "This change was already sent with different values. Try again.",
  });
