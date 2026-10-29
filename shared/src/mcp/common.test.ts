import { describe, expect, it } from "vitest";
import { dateInput, entry, idempotencyKey, quantity, timeZone, totalSummary } from "./common.ts";

describe("quantity", () => {
  it.each([
    { grams: 50 },
    { millilitres: 330 },
    { serving_id: "00000000-0000-4000-8000-0000000000c1", count: 2 },
  ])("accepts %j", (value) => {
    expect(quantity.safeParse(value).success).toBe(true);
  });

  it.each([
    { grams: 100, millilitres: 100 },
    { grams: 100, serving_id: "00000000-0000-4000-8000-0000000000c3", count: 1 },
    { serving_id: "00000000-0000-4000-8000-0000000000c3" },
    { count: 2 },
    {},
    { grams: 0 },
    { grams: 5000.5 },
    { millilitres: Number.POSITIVE_INFINITY },
    { grams: Number.NaN },
    { serving_id: "00000000-0000-4000-8000-0000000000c3", count: 51 },
    { serving_id: "", count: 1 },
    { grams: "100" },
  ])("rejects %j", (value) => {
    expect(quantity.safeParse(value).success).toBe(false);
  });
});

describe("dateInput", () => {
  it.each(["2026-10-26", "today", "yesterday"])("accepts %s", (value) => {
    expect(dateInput.safeParse(value).success).toBe(true);
  });

  it.each(["Today", "tomorrow", "2026-02-30", "26/10/2026", ""])("rejects %j", (value) => {
    expect(dateInput.safeParse(value).success).toBe(false);
  });
});

describe("timeZone", () => {
  it("accepts an IANA zone and rejects an offset", () => {
    expect(timeZone.safeParse("Europe/Dublin").success).toBe(true);
    expect(timeZone.safeParse("+01:00").success).toBe(false);
  });
});

describe("idempotencyKey", () => {
  it("needs 8 to 128 characters", () => {
    expect(idempotencyKey.safeParse("short").success).toBe(false);
    expect(idempotencyKey.safeParse("log-2026-10-26-lunch").success).toBe(true);
    expect(idempotencyKey.safeParse("k".repeat(129)).success).toBe(false);
  });
});

describe("totalSummary", () => {
  it("matches the totals module shapes", () => {
    expect(totalSummary.safeParse({ kind: "at_least", value: 73, unknown_entries: 1 }).success).toBe(true);
    expect(totalSummary.safeParse({ kind: "at_least", value: 73 }).success).toBe(false);
  });
});

describe("entry", () => {
  const valid = {
    entry_id: "00000000-0000-4000-8000-0000000000e1",
    version: 1,
    meal: "lunch",
    food_id: "00000000-0000-4000-8000-0000000000f3",
    food_label: "Brennans Wholemeal Bread",
    serving_label: "1 slice (40 g)",
    quantity: { serving_id: "00000000-0000-4000-8000-0000000000c1", count: 2 },
    conversion: {
      basis: "mass",
      amount: 80,
      via: "serving",
      serving_id: "00000000-0000-4000-8000-0000000000c1",
      grams_per_ml: null,
    },
    nutrients: {
      energy_kcal: 190.4,
      energy_kj: 802.4,
      fat_g: 2.6,
      saturates_g: 0.5,
      carbohydrate_g: 30.5,
      sugars_g: 2.2,
      fibre_g: 6,
      protein_g: 9.1,
      salt_g: 0.72,
    },
    client: "claude",
  };

  it("accepts a complete entry", () => {
    expect(entry.safeParse(valid).success).toBe(true);
  });

  it("bounds untrusted food labels", () => {
    expect(entry.safeParse({ ...valid, food_label: "x".repeat(201) }).success).toBe(false);
  });

  it("needs every nutrient key, with null for unknown", () => {
    const { salt_g: _salt, ...missing } = valid.nutrients;
    expect(entry.safeParse({ ...valid, nutrients: missing }).success).toBe(false);
    expect(entry.safeParse({ ...valid, nutrients: { ...valid.nutrients, salt_g: null } }).success).toBe(true);
  });
});
