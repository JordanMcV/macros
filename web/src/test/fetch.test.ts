import { describe, expect, it } from "vitest";
import { mockFetch, takeContractViolations } from "./fetch.ts";

describe("the strict fetch mock", () => {
  it("checks a diary request even when the handler throws", async () => {
    mockFetch({
      "POST /api/diary/quick-add": () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await fetch("/api/diary/quick-add", {
      method: "POST",
      body: JSON.stringify({ label: "no key", extra: 1 }),
    }).catch(() => undefined);

    const violations = takeContractViolations();
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("POST /api/diary/quick-add request");
  });

  it("checks a request answered with 204, and the JSON body of a Response reply", async () => {
    mockFetch({
      "POST /api/diary/set-day": { status: 204 },
      "GET /api/goals": new Response(JSON.stringify({ today: "2026-10-26" }), {
        headers: { "content-type": "application/json" },
      }),
    });
    await fetch("/api/diary/set-day", { method: "POST", body: JSON.stringify({ date: "2026-10-26" }) });
    await fetch("/api/goals");

    const violations = takeContractViolations();
    expect(violations.map((line) => line.split(":")[0])).toEqual([
      "POST /api/diary/set-day request",
      "GET /api/goals response 200",
    ]);
  });
});
