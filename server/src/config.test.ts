import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.ts";

const validEnv = {
  DATABASE_URL: "postgres://macros:abc123@postgres:5432/macros",
  PUBLIC_ORIGIN: "https://macros.test",
  RP_ID: "macros.test",
  BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
  ALERT_WEBHOOK_URL: "https://hooks.example/macros",
  TZ: "Europe/London",
  TRUSTED_PROXY_IP: "10.213.7.2",
};

const parse = (env: Record<string, string | undefined>) => parseConfig({ ...validEnv, ...env });

describe("config", () => {
  it("accepts a complete environment and applies defaults", () => {
    const result = parse({});
    expect(result.success).toBe(true);
    expect(result.success && result.data.MCP_LEGACY).toBe("reject");
    expect(result.success && result.data.CIMD_CLIENT_IDS).toHaveLength(3);
  });

  it.each(Object.keys(validEnv).filter((key) => key !== "ALERT_WEBHOOK_URL"))(
    "refuses to start without %s",
    (key) => {
      expect(parse({ [key]: undefined }).success).toBe(false);
    },
  );

  it("starts without an alert webhook, and reads an empty one as unset", () => {
    for (const value of [undefined, ""]) {
      const result = parse({ ALERT_WEBHOOK_URL: value });
      expect(result.success, String(value)).toBe(true);
      expect(result.success && result.data.ALERT_WEBHOOK_URL).toBeUndefined();
    }
  });

  it("refuses a blank alert webhook, and trims one that is set", () => {
    for (const value of [" ", "\n", "\r\n\t", "\u00a0"]) {
      expect(parse({ ALERT_WEBHOOK_URL: value }).success, JSON.stringify(value)).toBe(false);
    }
    const padded = parse({ ALERT_WEBHOOK_URL: " https://hooks.example/x\n" });
    expect(padded.success && padded.data.ALERT_WEBHOOK_URL).toBe("https://hooks.example/x");
  });

  it("takes the assistant base URL as an origin and path, without a trailing slash", () => {
    const set = parse({ ASSISTANT_BASE_URL: "https://model.example/api/" });
    expect(set.success && set.data.ASSISTANT_BASE_URL).toBe("https://model.example/api");
    for (const value of [
      "https://model.example/api?key=value",
      "https://model.example/api#part",
      "https://user:pass@model.example/api",
    ]) {
      expect(parse({ ASSISTANT_BASE_URL: value }).success, value).toBe(false);
    }
    expect(parse({ ASSISTANT_MODEL: "   " }).success).toBe(false);
    const model = parse({ ASSISTANT_MODEL: " deepseek/deepseek-v4.1-flash-1017 " });
    expect(model.success && model.data.ASSISTANT_MODEL).toBe("deepseek/deepseek-v4.1-flash-1017");
  });

  it("leaves the Open Food Facts lookup disabled unless a contact is set", () => {
    for (const value of [undefined, "", "   "]) {
      const result = parse({ OFF_USER_AGENT_CONTACT: value });
      expect(result.success && result.data.OFF_USER_AGENT_CONTACT).toBeUndefined();
    }
    const set = parse({ OFF_USER_AGENT_CONTACT: " me@example.com " });
    expect(set.success && set.data.OFF_USER_AGENT_CONTACT).toBe("me@example.com");
    expect(parse({ OFF_USER_AGENT_CONTACT: "https://example.com/contact" }).success).toBe(true);
  });

  it.each(["two words", "me (x)", "line\nbreak", "a".repeat(201)])(
    "refuses the Open Food Facts contact %j",
    (value) => {
      expect(parse({ OFF_USER_AGENT_CONTACT: value }).success).toBe(false);
    },
  );

  it("ignores the retired ADMIN_ORIGIN and ADMIN_ENABLED, so an old environment still starts", () => {
    const result = parse({ ADMIN_ORIGIN: "https://macros.test:8443", ADMIN_ENABLED: "true" });
    expect(result.success && Object.keys(result.data)).not.toContain("ADMIN_ENABLED");
    expect(result.success && Object.keys(result.data)).not.toContain("ADMIN_ORIGIN");
  });

  it("canonicalizes origins", () => {
    const result = parse({ PUBLIC_ORIGIN: "HTTPS://Macros.Test:443/" });
    expect(result.success && result.data.PUBLIC_ORIGIN).toBe("https://macros.test");
  });

  it.each([
    "https://macros.test/app",
    "https://user:pass@macros.test",
    "https://macros.test/?x=1",
    "https://macros.test/#frag",
    "ftp://macros.test",
    "macros.test",
  ])("rejects %s as an origin", (value) => {
    expect(parse({ PUBLIC_ORIGIN: value }).success).toBe(false);
  });

  it.each(["postgres:", "postgres://host", "postgres://host/", "postgres:///db", "mysql://host/db"])(
    "rejects DATABASE_URL %s",
    (value) => {
      expect(parse({ DATABASE_URL: value }).success).toBe(false);
    },
  );

  it("requires the RP ID to equal the public host", () => {
    expect(parse({ RP_ID: "other.test" }).success).toBe(false);
    expect(parse({ RP_ID: "test" }).success).toBe(false);
    expect(parse({ RP_ID: "Macros.Test" }).success).toBe(false);
    const tailnet = { PUBLIC_ORIGIN: "https://macros.example.ts.net" };
    expect(parse({ ...tailnet, RP_ID: "macros.example.ts.net" }).success).toBe(true);
    expect(parse({ ...tailnet, RP_ID: "ts.net" }).success).toBe(false);
    expect(parse({ ...tailnet, RP_ID: "net" }).success).toBe(false);
  });

  it("requires https unless the host is local", () => {
    expect(parse({ PUBLIC_ORIGIN: "http://macros.test" }).success).toBe(false);
    const local = parse({
      PUBLIC_ORIGIN: "http://localhost:3001",
      RP_ID: "localhost",
    });
    expect(local.success).toBe(true);
    const loopback = parse({
      PUBLIC_ORIGIN: "http://127.0.0.1:3001",
      RP_ID: "127.0.0.1",
    });
    expect(loopback.success).toBe(true);
    // WebAuthn has no IPv6 RP ID, so only check that the origin itself is accepted.
    const ipv6 = parse({ PUBLIC_ORIGIN: "http://[::1]:3001" });
    expect(ipv6.success ? [] : ipv6.error.issues.map((issue) => issue.path[0])).not.toContain(
      "PUBLIC_ORIGIN",
    );
  });

  it("rejects an unknown time zone, an offset, and a plain-http webhook", () => {
    expect(parse({ TZ: "Mars/Olympus" }).success).toBe(false);
    for (const offset of ["+01:00", "-05", "+0000"])
      expect(parse({ TZ: offset }).success, offset).toBe(false);
    for (const zone of ["UTC", "Etc/GMT+1", "America/New_York"])
      expect(parse({ TZ: zone }).success, zone).toBe(true);
    expect(parse({ ALERT_WEBHOOK_URL: "http://hooks.example/x" }).success).toBe(false);
  });

  it("normalizes TRUSTED_PROXY_IP and rejects a non-IP", () => {
    const result = parse({ TRUSTED_PROXY_IP: "::ffff:10.213.7.2" });
    expect(result.success && result.data.TRUSTED_PROXY_IP).toBe("10.213.7.2");
    expect(parse({ TRUSTED_PROXY_IP: "tailscale" }).success).toBe(false);
  });
});
