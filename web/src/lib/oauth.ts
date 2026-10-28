// The signed authorization query that Better Auth appends to /sign-in and /consent. Pages pass it
// back unchanged as oauth_query.
export function oauthQueryFrom(search: string) {
  const query = search.startsWith("?") ? search.slice(1) : search;
  return new URLSearchParams(query).has("sig") ? query : undefined;
}

export const currentOAuthQuery = () => oauthQueryFrom(window.location.search);

// Names for the default CIMD allowlist (server/src/config.ts), for the sign-in banner. The consent
// page uses the name from the client's metadata document instead.
const KNOWN_CLIENTS: Record<string, string> = {
  "https://claude.ai/oauth/mcp-oauth-client-metadata": "Claude",
  "https://claude.ai/oauth/claude-code-client-metadata": "Claude Code",
  "https://chatgpt.com/oauth/client.json": "ChatGPT",
};

export function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

export function clientLabel(clientId: string | null | undefined, name?: string | null) {
  if (name) return name;
  if (!clientId) return "An app";
  return KNOWN_CLIENTS[clientId] ?? hostOf(clientId) ?? "An app";
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopback(url: string) {
  try {
    return LOOPBACK_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

export const canWrite = (scopes: readonly string[]) => scopes.includes("macros:write");
