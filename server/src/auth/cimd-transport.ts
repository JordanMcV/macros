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

// A forged client assertion with an unknown key id makes Better Auth refetch the client's jwks_uri on
// every request. Callers within `ttlMs` of a fetch of the same URL share its response, so a burst of
// forged assertions costs one outbound fetch. A real key rotation is still seen within `ttlMs`.
export function withSharedFetches(fetch: Fetch, ttlMs: number): Fetch {
  const shared = new Map<string, { at: number; response: Promise<Response> }>();
  return (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const now = Date.now();
    for (const [key, entry] of shared) if (now - entry.at >= ttlMs) shared.delete(key);
    let entry = shared.get(url);
    if (!entry) {
      // Not tied to one caller's abort signal: the response serves every caller. A failure is not
      // shared, so the next caller tries again.
      const response = Promise.resolve().then(() => fetch(input));
      entry = { at: now, response };
      shared.set(url, entry);
      response.catch(() => shared.get(url) === entry && shared.delete(url));
    }
    return entry.response.then((response) => response.clone());
  };
}
