export const TICK_INTERVAL_MS = 60_000;

export interface Loop {
  // Stops after the current tick's current step, and resolves once it has.
  stop(): Promise<void>;
}

// One tick at a time (SDD 11.4): the next tick is scheduled only after the current one finishes, so
// ticks never overlap however long one takes. A failing tick is reported and the loop goes on.
export function startLoop(deps: {
  tick: (stopping: AbortSignal) => Promise<void>;
  onError: (error: unknown) => void;
  intervalMs?: number;
}): Loop {
  const interval = deps.intervalMs ?? TICK_INTERVAL_MS;
  const stopping = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;

  const run = () => {
    timer = undefined;
    running = deps
      .tick(stopping.signal)
      .catch(deps.onError)
      .finally(() => {
        running = undefined;
        if (!stopping.signal.aborted) {
          timer = setTimeout(run, interval);
        }
      });
  };
  run();

  return {
    async stop() {
      stopping.abort();
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      await running;
    },
  };
}
