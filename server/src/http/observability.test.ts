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
