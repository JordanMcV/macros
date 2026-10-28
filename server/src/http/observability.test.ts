import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EdgeEnv } from "./edge.ts";
import { onError, requestLog } from "./observability.ts";

describe("onError", () => {
  it("returns 500 JSON with the request id and logs no SQL or parameters", async () => {
    const lines: string[] = [];
    const capture = (line: unknown) => void lines.push(String(line));
    const spies = [
      vi.spyOn(console, "log").mockImplementation(capture),
      vi.spyOn(console, "error").mockImplementation(capture),
    ];
    try {
      const app = new Hono<EdgeEnv>();
      app.onError(onError);
      app.use(requestLog("public"));
      app.get("/boom", () => {
        throw new Error(
          'Failed query: insert into "account_links" ("code_hash") values ($1) params: 9f86d081',
          {
            cause: Object.assign(new Error("duplicate key value"), { code: "23505" }),
          },
        );
      });
      const res = await app.request("/boom");
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toMatchObject({ error: "internal_error" });
      expect(body.request_id).toBe(res.headers.get("x-request-id"));
      const entry = lines.map((line) => JSON.parse(line)).find((e) => e.message === "[Http] Unhandled error");
      expect(entry).toMatchObject({
        request_id: body.request_id,
        error_class: "Error",
        error_code: "23505",
        path: "/boom",
      });
      expect(lines.join("\n")).not.toMatch(/insert into|9f86d081|duplicate key/);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("Better Auth errors and messages", () => {
  it("routes a non-API error inside Better Auth to our onError without its SQL parameters", async () => {
    const { makeSignature } = await import("better-auth/crypto");
    const { unitDeps } = await import("../../test/deps.ts");
    const { testEnv } = await import("../../test/env.ts");
    const { createPublicApp } = await import("../app.ts");
    const lines: string[] = [];
    const capture = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    const spies = [
      vi.spyOn(console, "log").mockImplementation(capture),
      vi.spyOn(console, "error").mockImplementation(capture),
    ];
    try {
      const app = createPublicApp(unitDeps());
      // /jwks queries the database and does not catch: the error reaches our onError.
      const jwks = await app.request("/jwks");
      expect(jwks.status).toBe(500);
      expect(await jwks.json()).toMatchObject({ error: "internal_error" });
      const entry = lines.map((line) => JSON.parse(line)).find((e) => e.message === "[Http] Unhandled error");
      expect(entry).toMatchObject({
        path: "/jwks",
        error_class: "DrizzleQueryError",
        error_code: "ECONNREFUSED",
      });

      // A session lookup with a sentinel token: the failed query carries it as a parameter.
      const sentinel = `sentinel-${crypto.randomUUID()}`;
      const signed = `${sentinel}.${await makeSignature(sentinel, testEnv.BETTER_AUTH_SECRET)}`;
      const session = await app.request("/get-session", {
        headers: { cookie: `__Secure-better-auth.session_token=${encodeURIComponent(signed)}` },
      });
      expect(session.status).toBe(500);
      const output = lines.join("\n");
      expect(output).not.toContain(sentinel);
      // better-call prints "# SERVER_ERROR:" with the raw error when an error escapes unconverted.
      expect(output).not.toContain("# SERVER_ERROR");
      expect(output).not.toMatch(/Failed query/);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("describes an Error passed as the message instead of copying its text", async () => {
    const { betterAuthLog } = await import("../auth/auth.ts");
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line) => void lines.push(String(line)));
    try {
      const error = Object.assign(
        new Error('Failed query: select * from "session" where "user_id" = $1 params: SENTINEL-4'),
        {
          code: "42P01",
        },
      );
      betterAuthLog("error", error);
      const [entry] = lines.map((line) => JSON.parse(line));
      expect(entry).toMatchObject({
        ba_message: "error",
        errors: [{ error_class: "Error", error_code: "42P01" }],
      });
      expect(lines.join("\n")).not.toMatch(/SENTINEL|Failed query/);
    } finally {
      spy.mockRestore();
    }
  });

  it("logs library messages with URLs and query strings removed", async () => {
    const { betterAuthLog } = await import("../auth/auth.ts");
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line) => void lines.push(String(line)));
    try {
      betterAuthLog(
        "warn",
        "Invalid callbackURL: https://evil.example/cb?code=SENTINEL-1&state=x and /sign-out?token=SENTINEL-2",
        new Error("Failed query: select ... params: SENTINEL-3"),
      );
      const [entry] = lines.map((line) => JSON.parse(line));
      expect(entry).toMatchObject({
        message: "[BetterAuth] Log",
        ba_level: "warn",
        errors: [{ error_class: "Error" }],
      });
      expect(lines.join("\n")).not.toMatch(/SENTINEL/);
    } finally {
      spy.mockRestore();
    }
  });
});
