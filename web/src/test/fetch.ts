import { vi } from "vitest";
import { requestProblems, responseProblems } from "./contract.ts";

export interface Call {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Response;
type Handler = (call: Call) => Reply | Promise<Reply>;

export const json = (body: unknown, status = 200): Reply => ({ status, body });

// The API client turns a thrown fetch into a network error that a page may show quietly, so the
// mock also records each unmatched request, and test/setup.ts fails the test after it runs.
const unmatched: string[] = [];
// Diary API calls whose request or response breaks the contract (test/contract.ts).
const violations: string[] = [];

export function takeUnmatchedRequests() {
  return unmatched.splice(0);
}

export function takeContractViolations() {
  return violations.splice(0);
}

// Routes are "METHOD /path" without the query string, or "METHOD /prefix/*". An unmatched request
// fails the test.
export function mockFetch(routes: Record<string, Handler | Reply>) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const path = url.split("?")[0] ?? url;
    const call: Call = {
      method,
      url,
      path,
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    // A key ending in "/*" matches any path below it.
    const route =
      routes[`${method} ${path}`] ??
      Object.entries(routes).find(
        ([key]) => key.endsWith("/*") && `${method} ${path}`.startsWith(key.slice(0, -1)),
      )?.[1];
    if (!route) {
      unmatched.push(`${method} ${url}`);
      throw new Error(`Unexpected request: ${method} ${url}`);
    }
    // The request is checked before the handler runs, so a handler that throws (a network failure)
    // or answers 204 still has its request checked.
    violations.push(...requestProblems(method, path, call.body));
    const reply = typeof route === "function" ? await route(call) : route;
    if (reply instanceof Response) {
      if (reply.status !== 204 && reply.headers.get("content-type")?.includes("json")) {
        const body = await reply
          .clone()
          .json()
          .catch(() => undefined);
        violations.push(...responseProblems(method, path, reply.status, body));
      }
      return reply;
    }
    const status = reply.status ?? 200;
    if (status !== 204) violations.push(...responseProblems(method, path, status, reply.body ?? null));
    const body = status === 204 ? null : JSON.stringify(reply.body ?? null);
    return new Response(body, {
      status,
      headers: { "content-type": "application/json", ...reply.headers },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    calls,
    find: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path),
  };
}
