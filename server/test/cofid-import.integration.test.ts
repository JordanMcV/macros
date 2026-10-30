import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { normalisers } from "@macros/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { foods } from "../src/db/schema.ts";
import { importCommand } from "../src/foods/cofid-command.ts";
import { cofidEdition, importCofid } from "../src/foods/cofid-import.ts";
import { xlsxSheetReader } from "../src/foods/xlsx.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

type Cell = normalisers.CofidCell;

// The 2021 sheet's three header rows and hand-written rows in its layout. Values are realistic, not
// copied from the dataset.
const BASIS: Cell[] = [null, null, null, null, null, null, null, "per 100g"];
const NAMES: Cell[] = [
  "Food Code",
  "Food Name",
  "Description",
  "Group",
  "Previous",
  "Main data references",
  "Footnote",
  "Energy ",
  "Energy ",
  "Fat",
  "Saturates",
  "Carbohydrate",
  "Sugars",
  "Starch",
  "Fibre",
  "Protein",
  "Salt",
];
const UNITS: Cell[] = [
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  "(kJ)",
  "(kcal)",
  "(g)",
  "(g)",
  "(g)",
  "(g)",
  "(g)",
  "(g)",
  "(g)",
  "(g)",
];
const HEADER = [BASIS, NAMES, UNITS];

// kJ, kcal, fat, saturates, carbohydrate, sugars, starch, fibre, protein, salt
const row = (code: string, name: string, values: Cell[]): Cell[] => [
  code,
  name,
  "Hand-written test row",
  "AA",
  null,
  "Test",
  null,
  ...values,
];
const cheddar = row(
  "12-901",
  "Cheese, Cheddar, test",
  [1725.0833333333333, 416, 34.9, 21.7, 0.1, 0.1, 0, 0, 25.4, 1.8],
);
const oats = row("11-902", "Oats, rolled, test", [1580, 375, 8.1, 1.5, 60.4, 1.1, 59.3, 9, 10.9, "N"]);
const apple = row("14-903", "Apples, eating, test", [null, 51, 0.1, "N", 11.6, 11.6, 0, 1.8, 0.6, null]);
const impossible = row("11-904", "Biscuits, test", [2000, 480, 20, 10, 30, 45, 0, 2, 6, 0.5]);
const unparseable = row("11-905", "Bread, test", [1000, 240, 2, 0.5, 45, 3, 42, 6, "9.4 g", 1]);

describe.skipIf(!testDatabaseKind)(`CoFID import (${testDatabaseKind})`, () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);
  afterAll(() => database?.close());
  beforeEach(async () => {
    await database.db.delete(foods).where(eq(foods.source, "cofid"));
  });

  const stored = () =>
    database.db
      .select()
      .from(foods)
      .where(and(eq(foods.source, "cofid"), eq(foods.kind, "synced")));
  const imported = async (rows: Cell[][], edition = "2021", batchSize?: number) => {
    const result = await importCofid(database.db, rows, edition, batchSize);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };

  it("stores every valid row and counts the rejections by reason", async () => {
    const counts = await imported([...HEADER, cheddar, oats, apple, impossible, unparseable]);
    expect(counts).toEqual({
      read: 5,
      inserted: 3,
      updated: 0,
      unchanged: 0,
      rejected: 2,
      rejections: { impossible_values: 1, unparseable_value: 1 },
    });
    const rows = await stored();
    expect(rows.map((food) => food.sourceId).sort()).toEqual(["11-902", "12-901", "14-903"]);
    const cheese = rows.find((food) => food.sourceId === "12-901");
    expect(cheese).toMatchObject({
      name: "Cheese, Cheddar, test",
      sourceRevision: "2021",
      basis: "mass",
      inScope: true,
      visibility: "public",
      energyKj: 1725.0833333333333,
      energyKcal: 416,
      saltG: 1.8,
    });
    expect(rows.find((food) => food.sourceId === "11-902")?.saltG).toBeNull();
  });

  it("changes nothing on a rerun of the same edition", async () => {
    await imported([...HEADER, cheddar, oats]);
    const before = await stored();
    const counts = await imported([...HEADER, cheddar, oats]);
    expect(counts).toMatchObject({ read: 2, inserted: 0, updated: 0, unchanged: 2 });
    expect(await stored()).toEqual(before);
  });

  it("lets a newer edition replace an older one, and never the other way round", async () => {
    await imported([...HEADER, cheddar]);
    const newer = row("12-901", "Cheese, Cheddar, test", [1700, 410, 34, 21, 0.1, 0.1, 0, 0, 25, 1.7]);
    expect(await imported([...HEADER, newer], "2027")).toMatchObject({ updated: 1 });
    expect(await imported([...HEADER, cheddar], "2021")).toMatchObject({ unchanged: 1, updated: 0 });
    const [cheese] = await stored();
    expect(cheese).toMatchObject({ sourceRevision: "2027", energyKcal: 410 });
  });

  it("imports in batches", async () => {
    const many = Array.from({ length: 7 }, (_, index) =>
      row(`13-9${index}0`, `Test food ${index}`, [400, 95, 1, 0.2, 20, 2, 18, 1, 3, 0.1]),
    );
    expect(await imported([...HEADER, ...many], "2021", 3)).toMatchObject({ read: 7, inserted: 7 });
  });

  it("skips blank rows and rejects a repeated food code", async () => {
    const counts = await imported([...HEADER, cheddar, [null, " ", null], cheddar]);
    expect(counts).toMatchObject({
      read: 2,
      inserted: 1,
      rejected: 1,
      rejections: { duplicate_food_code: 1 },
    });
  });

  it.each([
    ["no per 100g row", [NAMES, UNITS, []], "not_per_100g"],
    ["no units row", [BASIS, NAMES, []], "missing_columns"],
    ["a duplicated column", [BASIS, [...NAMES, "Fat"], [...UNITS, "(g)"]], "duplicate_columns"],
    [
      "a renamed column",
      [BASIS, NAMES.map((name) => (name === "Food Code" ? "Code" : name)), UNITS],
      "missing_columns",
    ],
  ] as const)("refuses a sheet with %s and writes nothing", async (_label, header, code) => {
    const result = await importCofid(database.db, [...header, cheddar], "2021");
    expect(result).toMatchObject({ ok: false, error: { code } });
    expect(await stored()).toEqual([]);
  });

  it("refuses an edition that is not a year", async () => {
    expect(await importCofid(database.db, [...HEADER, cheddar], "2021b")).toMatchObject({
      ok: false,
      error: { code: "invalid_edition" },
    });
    expect(await stored()).toEqual([]);
  });
});

describe.skipIf(!testDatabaseKind)(`macros import cofid (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await startTestDatabase();
  }, 120_000);
  afterAll(() => database?.close());

  const NOTES: Cell[][] = [["UK Composition of Foods Labelling dataset 2021, A Author; Test Institute"]];
  async function run(args: string[], sheets: Record<string, Cell[][]> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await importCommand(args, {
      db: database.db,
      readSheet: async (_path, sheet) => {
        const rows = sheets[sheet];
        if (!rows) throw new Error(`Sheet "${sheet}" not found`);
        return rows;
      },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out, err };
  }

  it("imports the file and prints the counts", async () => {
    const result = await run(["cofid", "/data/labelling.xlsx"], {
      "Labelling dataset": [...HEADER, cheddar, impossible],
      "Dataset notes": NOTES,
    });
    expect(result).toEqual({
      code: 0,
      out: [
        "CoFID 2021: read 2, inserted 1, updated 0, unchanged 0, rejected 1",
        "  rejected impossible_values: 1",
      ],
      err: [],
    });
  });

  it("imports the hand-written xlsx fixture through the real reader", async () => {
    await database.db.delete(foods).where(eq(foods.source, "cofid"));
    const out: string[] = [];
    const code = await importCommand(
      ["cofid", fileURLToPath(new URL("./fixtures/cofid/labelling.xlsx", import.meta.url))],
      {
        db: database.db,
        readSheet: xlsxSheetReader(Readable.from([])),
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      },
    );
    expect({ code, out }).toEqual({
      code: 0,
      out: ["CoFID 2021: read 3, inserted 3, updated 0, unchanged 0, rejected 0"],
    });
  });

  it("takes the edition from --edition when the notes have none", async () => {
    const sheets = { "Labelling dataset": [...HEADER, oats], "Dataset notes": [["No citation"]] };
    expect((await run(["cofid", "/data/x.xlsx"], sheets)).err).toEqual([
      'No edition year in the "Dataset notes" sheet. Give it with --edition YYYY.',
    ]);
    expect((await run(["cofid", "/data/x.xlsx", "--edition", "2021"], sheets)).code).toBe(0);
  });

  it("refuses a sheet whose header check fails, and says nothing was imported", async () => {
    const result = await run(["cofid", "/data/x.xlsx"], {
      "Labelling dataset": [BASIS, [...NAMES, "Fat"], [...UNITS, "(g)"], cheddar],
      "Dataset notes": NOTES,
    });
    expect(result.code).toBe(1);
    expect(result.err[0]).toMatch(/^Refused, nothing imported: .*more than one column named Fat \(g\)/);
  });

  it("reports a file it cannot read", async () => {
    const result = await run(["cofid", "/data/x.xlsx"], {});
    expect(result).toMatchObject({
      code: 1,
      err: ['Cannot read /data/x.xlsx: Sheet "Labelling dataset" not found'],
    });
  });

  it.each([
    [[]],
    [["off", "/data/x.xlsx"]],
    [["cofid"]],
    [["cofid", "a", "b"]],
    [["cofid", "a", "--unknown"]],
  ])("answers 64 with the usage for %j", async (args) => {
    expect(await run(args)).toMatchObject({
      code: 64,
      err: ["usage: macros import cofid <path-to-xlsx> [--edition YYYY]"],
    });
  });
});

describe("cofidEdition", () => {
  it("reads the year from the citation in the dataset notes", () => {
    expect(
      cofidEdition([
        ["Notes"],
        [
          null,
          "UK Composition of Foods Labelling dataset 2021, A Author, B Author; Test Institute, April 2021",
        ],
      ]),
    ).toBe("2021");
    expect(cofidEdition([["No citation here"]])).toBeUndefined();
  });
});
