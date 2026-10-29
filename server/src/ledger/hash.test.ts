import { describe, expect, it } from "vitest";
import { canonicalJson, requestHash } from "./hash.ts";

describe("canonicalJson", () => {
  it("sorts object keys at every depth", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [{ z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[{"y":2,"z":1}],"d":2},"b":1}',
    );
  });

  it("normalises numbers", () => {
    expect(canonicalJson({ a: -0, b: 1.0, c: 1e21, d: 0.1 + 0.2 })).toBe(
      '{"a":0,"b":1,"c":1e+21,"d":0.30000000000000004}',
    );
  });

  it("normalises strings to NFC", () => {
    expect(canonicalJson("Café")).toBe(canonicalJson("Café"));
  });

  it("drops undefined members and keeps array order", () => {
    expect(canonicalJson({ a: undefined, b: [2, 1] })).toBe('{"b":[2,1]}');
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it("writes dates as ISO instants", () => {
    expect(canonicalJson({ at: new Date("2026-10-26T12:00:00Z") })).toBe('{"at":"2026-10-26T12:00:00.000Z"}');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 10n, () => 1, new Map(), Symbol("x")])(
    "refuses %s instead of collapsing it",
    (value) => {
      expect(() => canonicalJson({ value })).toThrow(TypeError);
    },
  );
});

describe("requestHash", () => {
  const request = {
    idempotency_key: "key-0001-aaaa",
    date: "2026-10-26",
    meal: "lunch",
    items: [{ food_id: "f_1", grams: 50 }],
  };

  it("is the same for the same request in any key order, with any idempotency key", () => {
    const reordered = {
      items: [{ grams: 50.0, food_id: "f_1" }],
      meal: "lunch",
      date: "2026-10-26",
      idempotency_key: "another-key-0002",
    };
    expect(requestHash("log_foods", reordered)).toBe(requestHash("log_foods", request));
    expect(requestHash("log_foods", request)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("differs for a different request or kind", () => {
    expect(requestHash("log_foods", { ...request, meal: "dinner" })).not.toBe(
      requestHash("log_foods", request),
    );
    expect(requestHash("quick_add", request)).not.toBe(requestHash("log_foods", request));
    expect(requestHash("log_foods", { ...request, items: [{ food_id: "f_1", grams: 50.5 }] })).not.toBe(
      requestHash("log_foods", request),
    );
  });

  it("keeps a missing field and a null field apart", () => {
    expect(requestHash("set_day", { date: "today", notes: null })).not.toBe(
      requestHash("set_day", { date: "today" }),
    );
  });
});
