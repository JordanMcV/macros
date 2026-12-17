import { describe, expect, it } from "vitest";
import { type LabelReading, labelImage, labelReading, parseLabel, printedNumber } from "./label.ts";

const bread = {
  basis: "100g",
  kj: 934,
  kcal: 221,
  fat: 2.6,
  saturates: 0.5,
  carbohydrate: 38.4,
  sugars: 3.1,
  fibre: 5.9,
  protein: 8.2,
  salt: 0.97,
  serving_size: 45,
  serving_unit: "g",
  serving_label: "1 slice",
  per_serving: {
    kj: 420,
    kcal: 99,
    fat: 1.2,
    saturates: 0.2,
    carbohydrate: 17.3,
    sugars: 1.4,
    fibre: 2.7,
    protein: 3.7,
    salt: 0.44,
  },
  name: null,
  brand: null,
};

describe("printedNumber", () => {
  it.each([
    [2.6, 2.6],
    ["5.1g", 5.1],
    ["0,5 g", 0.5],
    ["<0.5", 0],
    ["Trace", 0],
    ["1398 kJ", 1398],
    ["-", null],
    ["", null],
    [null, null],
    [-1, null],
    [Number.NaN, null],
  ])("reads %j as %j", (value, expected) => expect(printedNumber(value)).toBe(expected));
});

describe("parseLabel", () => {
  it("reads a label whose values agree, with nothing to check", () => {
    const reading = parseLabel(bread);
    expect(reading).toEqual({
      name: null,
      brand: null,
      values_per: "100g",
      serving: { label: "1 slice", size: 45, unit: "g" },
      nutrients: {
        energy_kcal: 221,
        fat_g: 2.6,
        saturates_g: 0.5,
        carbohydrate_g: 38.4,
        sugars_g: 3.1,
        fibre_g: 5.9,
        protein_g: 8.2,
        salt_g: 0.97,
      },
      check: [],
      not_read: [],
    });
    expect(labelReading.safeParse(reading).success).toBe(true);
  });

  it("reads a number printed without its leading zero", () => {
    expect([".7", ".79g", ",5 g", "0.7", "27", "<.5"].map(printedNumber)).toEqual([
      0.7, 0.79, 0.5, 0.7, 27, 0,
    ]);
  });

  it("takes back a reading from the app, which leaves out null values", () => {
    const { name, brand, nutrients, ...reading } = parseLabel({ ...bread, salt: null }) as LabelReading;
    const { salt_g, ...read } = nutrients;
    expect(labelReading.parse({ ...reading, nutrients: read })).toEqual({
      ...reading,
      name,
      brand,
      nutrients: { ...read, salt_g },
    });
  });

  it("marks a value that disagrees with the serving column", () => {
    // Ryvita prints 17 g of fibre, and 1.8 g in a 10.5 g slice.
    const reading = parseLabel({
      ...bread,
      kj: 1401,
      kcal: 334,
      fat: 1.4,
      saturates: 0.2,
      carbohydrate: 64,
      sugars: 1.9,
      fibre: 12,
      protein: 9,
      salt: 0.6,
      serving_size: 10.5,
      per_serving: { kj: 147, kcal: 35, fat: 0.1, carbohydrate: 6.7, sugars: 0.2, fibre: 1.8, protein: 0.9 },
    });
    expect(reading?.check).toEqual(["fibre_g"]);
  });

  it("ignores a serving column that describes something else, such as the food with milk", () => {
    const reading = parseLabel({
      ...bread,
      per_serving: { kcal: 180, fat: 4.1, carbohydrate: 25, sugars: 8, fibre: 2.7, protein: 8, salt: 0.6 },
    });
    expect(reading?.check).toEqual([]);
  });

  it("marks energy that does not match the kJ or the nutrients", () => {
    expect(parseLabel({ ...bread, kcal: 271, per_serving: null })?.check).toEqual([
      "energy_kcal",
      "fat_g",
      "carbohydrate_g",
      "protein_g",
    ]);
  });

  it("marks a part larger than its whole and an impossible amount", () => {
    expect(parseLabel({ ...bread, sugars: 41, per_serving: null })?.check).toEqual([
      "carbohydrate_g",
      "sugars_g",
    ]);
    expect(parseLabel({ ...bread, salt: 970, per_serving: null })?.check).toEqual(["salt_g"]);
  });

  it("reports required values it could not read, and not a missing fibre", () => {
    expect(parseLabel({ ...bread, salt: null, fibre: null })?.not_read).toEqual(["salt_g"]);
  });

  it("takes the unit from the basis and the serving", () => {
    expect(parseLabel({ ...bread, basis: "100ml", serving_size: 250 })?.serving?.unit).toBe("ml");
    expect(parseLabel({ ...bread, basis: "serving", serving_unit: "ml" })).toMatchObject({
      values_per: "serving",
      serving: { unit: "ml" },
    });
    expect(parseLabel({ ...bread, serving_size: null })?.serving).toBeNull();
  });

  it("finds no label without at least three values", () => {
    expect(parseLabel({ kcal: 221, fat: 2 })).toBeNull();
    expect(parseLabel(null)).toBeNull();
    expect(parseLabel([])).toBeNull();
  });
});

describe("labelImage", () => {
  it("accepts a base64 JPEG only", () => {
    expect(labelImage.safeParse("/9j/4AAQSkZJRg==").success).toBe(true);
    expect(labelImage.safeParse("iVBORw0KGgo=").success).toBe(false);
    expect(labelImage.safeParse("data:image/jpeg;base64,/9j/4AAQ").success).toBe(false);
  });
});
