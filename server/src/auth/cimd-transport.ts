type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>;

// The CIMD Node transport awaits dns.lookup before it passes the abort signal on, so the plugin's
// own timeout does not bound DNS. This wrapper settles at the deadline whatever the inner call does.
export function withDeadline(fetch: Fetch, ms: number): Fetch {
  return (input, init) => {
    const deadline = AbortSignal.timeout(ms);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    return new Promise<Response>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve()
        .then(() => fetch(input, { ...init, signal }))
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", onAbort));
    });
  };
}
