import { describe, expect, it } from "vitest";
import { normaliseSearchText } from "./search.ts";

describe("normaliseSearchText", () => {
  it.each([
    ["Porridge Oats", "porridge oats"],
    ["Crème Fraîche", "creme fraiche"],
    ["Café au lait", "cafe au lait"],
    ["Bláthach (buttermilk)", "blathach buttermilk"],
    ["Brennan's Wholemeal", "brennans wholemeal"],
    ["Brennan’s Wholemeal", "brennans wholemeal"],
    ["M&S  Greek-style   yogurt", "m s greek style yogurt"],
    ["Coke Zero, 330ml!", "coke zero 330ml"],
    ["Semi-skimmed milk 1.5%", "semi skimmed milk 1 5"],
    ["  --- ", ""],
    ["", ""],
    ["Weißbier", "weissbier"],
    ["Smørrebrød", "smorrebrod"],
    ["Œufs", "oeufs"],
    ["Łosoś", "losos"],
    ["ＦＵＬＬ　ＷＩＤＴＨ", "full width"],
    ["Ẓ̌ stacked marks", "z stacked marks"],
    ["Sugar\tfree\nsquash", "sugar free squash"],
    ["日本茶 green tea", "日本茶 green tea"],
  ])("normalises %j to %j", (input, expected) => {
    expect(normaliseSearchText(input)).toBe(expected);
  });

  it("gives the same result for stored text and a query typed differently", () => {
    expect(normaliseSearchText("BRENNANS wholemeal")).toBe(normaliseSearchText("Brennan's Wholemeal"));
    expect(normaliseSearchText("creme fraiche")).toBe(normaliseSearchText("Crème fraîche"));
  });

  it("is idempotent", () => {
    const once = normaliseSearchText("Brennan's Crème-Fraîche, 1.5%");
    expect(normaliseSearchText(once)).toBe(once);
  });
});
