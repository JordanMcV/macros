import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OFF_DELTA_BASE_URL, parseDeltaIndex, planDeltas } from "./off-delta.ts";

// Five consecutive files in the real index format, newest first.
const index = readFileSync(new URL("./fixtures/off-delta-index.txt", import.meta.url), "utf8");

function plan(text: string, cursor: string | null) {
  const result = planDeltas(text, cursor);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

describe("parseDeltaIndex", () => {
  it("orders units by their time range, oldest first", () => {
    const { units, ignored } = parseDeltaIndex(index);
    expect(units.map((unit) => unit.from)).toEqual([
      1792737062, 1792823267, 1792910432, 1792997789, 1793079340,
    ]);
    expect(ignored).toEqual([]);
  });

  it("builds the unit id, URL, and cursor from the file name", () => {
    expect(parseDeltaIndex(index).units[0]).toEqual({
      unit_id: "openfoodfacts_products_1792737062_1792823267.json.gz",
      url: `${OFF_DELTA_BASE_URL}openfoodfacts_products_1792737062_1792823267.json.gz`,
      from: 1792737062,
      to: 1792823267,
      cursor: "1792823267",
    });
  });

  it("gives the same order for any line order, and drops duplicates", () => {
    const lines = index.trim().split("\n");
    const shuffled = [lines[2], lines[0], lines[4], lines[1], lines[3], lines[0]].join("\r\n");
    expect(parseDeltaIndex(shuffled)).toEqual(parseDeltaIndex(index));
  });

  it("ignores lines that are not delta files, and skips blank lines", () => {
    const text = `${index}\n\nindex.txt\nopenfoodfacts_products_200_100.json.gz\nopenfoodfacts_products_1_2.jsonl\n<html>\n`;
    expect(parseDeltaIndex(text).ignored).toEqual([
      "index.txt",
      "openfoodfacts_products_200_100.json.gz",
      "openfoodfacts_products_1_2.jsonl",
      "<html>",
    ]);
  });
});

describe("planDeltas", () => {
  it("returns only units after the cursor", () => {
    const result = plan(index, "1792910432");
    expect(result.units.map((unit) => unit.from)).toEqual([1792910432, 1792997789, 1793079340]);
    expect(result.gaps).toEqual([]);
  });

  it("returns nothing when the cursor is at the newest unit", () => {
    expect(plan(index, "1793168139").units).toEqual([]);
  });

  it("plans a unit that overlaps the cursor again", () => {
    expect(plan(index, "1793000000").units.map((unit) => unit.from)).toEqual([1792997789, 1793079340]);
  });

  it("reports a gap between the cursor and the oldest available unit", () => {
    const result = plan(index, "1792600000");
    expect(result.units).toHaveLength(5);
    expect(result.gaps).toEqual([{ from: 1792600000, to: 1792737062 }]);
  });

  it("reports a gap between units", () => {
    const missingMiddle = index
      .split("\n")
      .filter((line) => !line.includes("1792910432_1792997789"))
      .join("\n");
    expect(plan(missingMiddle, "1792737062").gaps).toEqual([{ from: 1792910432, to: 1792997789 }]);
  });

  it("never moves the cursor back over a range nested in an earlier one", () => {
    const nested = ["openfoodfacts_products_100_400.json.gz", "openfoodfacts_products_200_300.json.gz"].join(
      "\n",
    );
    expect(plan(nested, "50").units.map((unit) => [unit.unit_id, unit.cursor])).toEqual([
      ["openfoodfacts_products_100_400.json.gz", "400"],
      ["openfoodfacts_products_200_300.json.gz", "400"],
    ]);
  });

  it("starts new cursors from the furthest cursor already planned", () => {
    const relisted = [
      "openfoodfacts_products_200_300.json.gz",
      "openfoodfacts_products_250_350.json.gz",
    ].join("\n");
    const result = planDeltas(relisted, "50", OFF_DELTA_BASE_URL, "400");
    expect(result.ok && result.value.units.map((unit) => unit.cursor)).toEqual(["400", "400"]);
    // Gaps are still judged from the applied cursor.
    expect(result.ok && result.value.gaps).toEqual([{ from: 50, to: 200 }]);
  });

  it("reports the newest upstream time", () => {
    expect(plan(index, "1792737062").newest_at).toBe(1793168139);
    expect(plan("", "1792737062")).toEqual({ units: [], gaps: [], newest_at: null, ignored: [] });
  });

  it("refuses to plan without a cursor", () => {
    expect(planDeltas(index, null)).toMatchObject({ ok: false, error: { code: "no_cursor" } });
  });

  it.each(["", "abc", "-5", "1792737062.5"])("rejects the cursor %j", (cursor) => {
    expect(planDeltas(index, cursor)).toMatchObject({ ok: false, error: { code: "invalid_cursor" } });
  });

  it("is deterministic", () => {
    expect(planDeltas(index, "1792800000")).toEqual(planDeltas(index, "1792800000"));
  });
});
