import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiError } from "../api/http.ts";
import { nutrients } from "../test/diary.ts";
import {
  describeClient,
  describeQuantity,
  describeTotal,
  entryUnknowns,
  formatDay,
  formatNutrient,
  servingText,
  unknownNote,
} from "./diary.ts";
import { writeError } from "./writes.tsx";

describe("diary display helpers", () => {
  it("names the writer of an entry: the web, the iPhone app, or an MCP client", () => {
    expect(describeClient("web")).toBe("web");
    expect(describeClient("ios")).toBe("via iPhone");
    expect(describeClient("Claude")).toBe("via Claude");
  });

  it("formats with the shared rounding, compact unless fixed", () => {
    expect(formatNutrient("energy_kcal", 2199.5)).toBe("2,200");
    expect(formatNutrient("protein_g", 160)).toBe("160");
    expect(formatNutrient("protein_g", 43.65)).toBe("43.7");
    expect(formatNutrient("carbohydrate_g", 32, { fixed: true })).toBe("32.0");
    expect(formatNutrient("salt_g", 0.125)).toBe("0.13");
  });

  it("words totals as SDD 14 asks", () => {
    expect(describeTotal("protein_g", { kind: "complete", value: 73 })).toBe("73 g");
    expect(describeTotal("protein_g", { kind: "at_least", value: 73, unknown_entries: 1 })).toBe(
      "at least 73 g",
    );
    expect(describeTotal("energy_kcal", { kind: "unknown", unknown_entries: 2 })).toBe("unknown");
  });

  it("joins the unknown totals into one note", () => {
    expect(
      unknownNote([
        ["energy_kcal", { kind: "complete", value: 500 }],
        ["protein_g", { kind: "at_least", value: 10, unknown_entries: 2 }],
        ["fat_g", { kind: "unknown", unknown_entries: 1 }],
      ]),
    ).toBe("Protein is unknown for 2 entries and fat for every entry, so those totals are minimums.");
    expect(unknownNote([["protein_g", { kind: "complete", value: 10 }]])).toBeNull();
  });

  it("describes quantities, servings, and unknown nutrients", () => {
    expect(describeQuantity({ quantity: { grams: 49.96 }, serving_label: null, conversion: null })).toBe(
      "50 g",
    );
    const conversion = {
      basis: "mass" as const,
      amount: 80,
      via: "serving" as const,
      serving_id: "s",
      grams_per_ml: null,
    };
    expect(
      describeQuantity({ quantity: { serving_id: "s", count: 2 }, serving_label: "1 slice", conversion }),
    ).toBe("2 × 1 slice (40 g)");
    expect(
      describeQuantity({
        quantity: { serving_id: "s", count: 1 },
        serving_label: "1 can (330 ml)",
        conversion: null,
      }),
    ).toBe("1 can (330 ml)");
    expect(
      describeQuantity({
        quantity: { serving_id: "s", count: 2 },
        serving_label: "1 slice",
        conversion: null,
      }),
    ).toBe("2 × 1 slice");
    expect(describeQuantity({ quantity: null, serving_label: null, conversion: null })).toBe("Quick add");
    expect(servingText({ serving_id: "s", label: "1 slice", grams: 40, ml: null })).toBe("1 slice (40 g)");
    expect(servingText({ serving_id: "s", label: "1 slice (40 g)", grams: 40, ml: null })).toBe(
      "1 slice (40 g)",
    );
    expect(
      entryUnknowns({
        nutrients: nutrients({ energy_kcal: 10, protein_g: null, carbohydrate_g: null, fat_g: 1 }),
      }),
    ).toBe("protein and carbs unknown");
  });

  it("formats calendar dates without moving them across time zones", () => {
    expect(formatDay("2026-10-26")).toBe("Mon 26 Oct 2026");
  });
});

describe("write errors", () => {
  it.each([
    ["food_not_found", "This food is no longer available. Search for it again."],
    ["already_undone", "This change was already undone."],
    ["not_rescalable", "This entry has no amount to change, because it was quick added."],
    ["idempotency_conflict", "This change was already sent with different values. Try again."],
    ["invalid_date", "That date is not valid."],
  ])("explains %s", (code, text) => {
    expect(writeError(new ApiError(409, code, code))).toBe(text);
  });
});

describe("touch targets", () => {
  const css = readFileSync(join(import.meta.dirname, "../styles.css"), "utf8");
  const rule = (selector: string) => css.slice(css.indexOf(`${selector} {`)).split("}")[0];

  it("leaves room for a toast above the navigation, so the last control can scroll clear", () => {
    expect(rule(".app-shell:has(.toast)")).toContain("padding-bottom: calc(57px + 80px");
  });

  it.each([".segmented label", ".stepper", ".amount-field", "select.input"])(
    "gives %s the 44 px minimum",
    (selector) => {
      expect(rule(selector)).toMatch(/(min-height|height): var\(--target-min\)/);
    },
  );

  it.each([".stepper__value", ".stepper button"])("makes %s fill the stepper height", (selector) => {
    expect(rule(selector)).toContain("height: 100%");
  });
});
