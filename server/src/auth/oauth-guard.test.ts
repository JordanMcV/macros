import { describe, expect, it } from "vitest";
import { CLAUDE_CODE_CLIENT_ID, redirectAllowed } from "./oauth-guard.ts";

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CHATGPT = "https://chatgpt.com/oauth/client.json";

describe("redirectAllowed", () => {
  it.each([
    [CLAUDE, "https://claude.ai/api/mcp/auth_callback", true],
    [CHATGPT, "https://chatgpt.com/connector_platform_oauth_redirect", true],
    ["https://chatgpt.com/oauth/abc123/client.json", "https://chatgpt.com/connector/oauth/abc123", true],
    [CLAUDE, "http://localhost:5555/callback", false],
    [CLAUDE, "https://evil.example/callback", false],
    [CLAUDE, "http://claude.ai/api/mcp/auth_callback", false],
    [CHATGPT, "https://claude.ai/api/mcp/auth_callback", false],
    [CLAUDE_CODE_CLIENT_ID, "http://localhost:53682/callback", true],
    [CLAUDE_CODE_CLIENT_ID, "http://127.0.0.1:4000/callback", true],
    [CLAUDE_CODE_CLIENT_ID, "https://claude.ai/code-callback", false],
    [CLAUDE_CODE_CLIENT_ID, "http://[::1]:4000/callback", false],
    [CLAUDE_CODE_CLIENT_ID, "http://user@localhost/callback", false],
    [CLAUDE, "https://claude.ai/api/mcp/auth_callback#x", false],
    [CLAUDE, "not a url", false],
  ])("%s -> %s is %s", (clientId, redirect, expected) => {
    expect(redirectAllowed(clientId, redirect)).toBe(expected);
  });
});
