import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export type Negotiation = "legacy" | { pin: string };
export const MODERN: Negotiation = { pin: "2026-07-28" };

export interface McpCallResult {
  status: number;
  result?: Awaited<ReturnType<Client["callTool"]>>;
  error?: unknown;
  challenge?: string | null;
  tools?: string[];
}

// Connects a real SDK client over Streamable HTTP with a bearer token, calls one tool, and
// reports the first failing HTTP status (or 200) with its WWW-Authenticate challenge.
export async function callTool(
  url: string,
  accessToken: string,
  name = "get_day",
  args: Record<string, unknown> = { date: "today" },
  mode: Negotiation = MODERN,
): Promise<McpCallResult> {
  let failure: { status: number; challenge: string | null } | undefined;
  const authorizedFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${accessToken}`);
    const res = await fetch(input, { ...init, headers });
    // A 2025-era client probes GET for an SSE stream and tolerates the 405; only POSTs count.
    if (res.status >= 400 && init?.method === "POST" && !failure)
      failure = { status: res.status, challenge: res.headers.get("www-authenticate") };
    return res;
  };
  const client = new Client(
    { name: "macros-spike-test", version: "0.0.0" },
    { versionNegotiation: { mode } },
  );
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { fetch: authorizedFetch }));
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    const result = await client.callTool({ name, arguments: args });
    if (failure) return { ...failure, result, tools };
    return { status: result.isError ? 500 : 200, result, tools };
  } catch (error) {
    return { status: failure?.status ?? 0, challenge: failure?.challenge, error };
  } finally {
    await client.close().catch(() => {});
  }
}
