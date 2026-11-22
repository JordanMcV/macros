import { readFileSync } from "node:fs";
import type { normalisers } from "@macros/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { foodServings, foods } from "../src/db/schema.ts";
import { COFID_EDITIONS, importCommand } from "../src/foods/cofid-command.ts";
import { importCofid } from "../src/foods/cofid-import.ts";
import { parseSheet, sha256 } from "../src/foods/xlsx.ts";
import { foodsFor } from "../src/repository/foods.ts";
import { mergeSyncedFood } from "../src/repository/synced.ts";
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
    await database.db
      .delete(foodServings)
      .where(
        inArray(
          foodServings.foodId,
          database.db.select({ id: foods.id }).from(foods).where(eq(foods.source, "cofid")),
        ),
      );
    await database.db.delete(foods).where(eq(foods.source, "cofid"));
  });

  const stored = () =>
    database.db
      .select()
      .from(foods)
      .where(and(eq(foods.source, "cofid"), eq(foods.kind, "synced")));
  const imported = async (rows: Cell[][], edition = "2021") => {
    const result = await importCofid(database.db, rows, edition);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };

  it("stores every row of a valid sheet", async () => {
    expect(await imported([...HEADER, cheddar, oats, apple])).toEqual({
      read: 3,
      inserted: 3,
      updated: 0,
      unchanged: 0,
    });
    const rows = await stored();
    expect(rows.map((food) => food.sourceId).sort()).toEqual(["11-902", "12-901", "14-903"]);
    expect(rows.find((food) => food.sourceId === "12-901")).toMatchObject({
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

  it("stores the household portions of a listed food, smallest first", async () => {
    const egg = row("12-937", "Eggs, test", [550, 131, 9, 2.6, 0, 0, 0, 0, 12.6, 0.4]);
    await imported([...HEADER, egg]);
    const [food] = await stored();
    if (!food) throw new Error("No food stored");
    const scope = { userId: crypto.randomUUID(), client: "web", clientLabel: "Web", grantId: null };
    const servings = await foodsFor(database.db, scope).servings(food.id);
    expect(servings.map((serving) => [serving.label, serving.grams])).toEqual([
      ["1 medium egg", 50],
      ["1 large egg", 58],
    ]);
  });

  it("refuses the whole sheet when any row is invalid, listing the rows, and writes nothing", async () => {
    const result = await importCofid(
      database.db,
      [...HEADER, cheddar, impossible, oats, unparseable],
      "2021",
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "rejected_rows",
        total: 2,
        rows: [
          { row: 5, code: "11-904", reason: "impossible_values" },
          { row: 7, code: "11-905", reason: "unparseable_value", detail: 'Protein (g) is "9.4 g"' },
        ],
      },
    });
    expect(await stored()).toEqual([]);
  });

  it("refuses a repeated food code, and lists at most 20 rows", async () => {
    expect(await importCofid(database.db, [...HEADER, cheddar, oats, cheddar], "2021")).toMatchObject({
      ok: false,
      error: {
        code: "rejected_rows",
        total: 1,
        rows: [{ row: 6, code: "12-901", reason: "duplicate_food_code" }],
      },
    });
    const many = Array.from({ length: 25 }, (_, index) => row(`13-${100 + index}`, "", [400, 95]));
    const result = await importCofid(database.db, [...HEADER, ...many], "2021");
    expect(result).toMatchObject({ ok: false, error: { code: "rejected_rows", total: 25 } });
    expect(!result.ok && result.error.code === "rejected_rows" ? result.error.rows : []).toHaveLength(20);
    expect(await stored()).toEqual([]);
  });

  it.each([
    ["no rows", []],
    ["only blank rows", [[null, " ", null]]],
  ])("refuses a sheet with %s", async (_label, rows) => {
    expect(await importCofid(database.db, [...HEADER, ...rows], "2021")).toMatchObject({
      ok: false,
      error: { code: "no_rows" },
    });
  });

  it("skips blank rows between data rows", async () => {
    expect(await imported([...HEADER, cheddar, [null, " ", null], oats])).toMatchObject({
      read: 2,
      inserted: 2,
    });
  });

  it("writes nothing when a later write fails: the import is one transaction", async () => {
    let calls = 0;
    const failing = async (
      executor: Parameters<typeof mergeSyncedFood>[0],
      food: normalisers.NormalisedFood,
    ) => {
      calls += 1;
      if (calls === 3) throw new Error("injected failure");
      return mergeSyncedFood(executor, food);
    };
    await expect(
      importCofid(database.db, [...HEADER, cheddar, oats, apple], "2021", failing),
    ).rejects.toThrow("injected failure");
    expect(calls).toBe(3);
    expect(await stored()).toEqual([]);
  });

  it("writes and locks nothing on a rerun of the same edition", async () => {
    await imported([...HEADER, cheddar, oats]);
    const before = await stored();
    // xmax changes when a row is updated or locked FOR UPDATE, as an ON CONFLICT DO UPDATE would.
    const xmax = async () =>
      (
        (await database.db.execute(
          sql`select source_id, xmax::text as xmax from foods where source = 'cofid' order by source_id`,
        )) as unknown as { rows: { source_id: string; xmax: string }[] }
      ).rows;
    const xmaxBefore = await xmax();
    let merges = 0;
    const counting = async (
      executor: Parameters<typeof mergeSyncedFood>[0],
      food: normalisers.NormalisedFood,
    ) => {
      merges += 1;
      return mergeSyncedFood(executor, food);
    };
    const result = await importCofid(database.db, [...HEADER, cheddar, oats], "2021", counting);
    expect(result).toEqual({ ok: true, value: { read: 2, inserted: 0, updated: 0, unchanged: 2 } });
    expect(merges).toBe(0);
    expect(await xmax()).toEqual(xmaxBefore);
    expect(await stored()).toEqual(before);

    // Only the new row goes to the merge.
    expect(await importCofid(database.db, [...HEADER, cheddar, oats, apple], "2021", counting)).toEqual({
      ok: true,
      value: { read: 3, inserted: 1, updated: 0, unchanged: 2 },
    });
    expect(merges).toBe(1);
  });

  it("lets a newer edition replace an older one, and never the other way round", async () => {
    await imported([...HEADER, cheddar]);
    const newer = row("12-901", "Cheese, Cheddar, test", [1700, 410, 34, 21, 0.1, 0.1, 0, 0, 25, 1.7]);
    expect(await imported([...HEADER, newer], "2027")).toMatchObject({ updated: 1 });
    expect(await imported([...HEADER, cheddar], "2021")).toMatchObject({ unchanged: 1, updated: 0 });
    const [cheese] = await stored();
    expect(cheese).toMatchObject({ sourceRevision: "2027", energyKcal: 410 });
  });

  it.each([
    [
      "kJ and kcal units swapped",
      [BASIS, NAMES, UNITS.map((unit, i) => (i === 7 ? "(kcal)" : i === 8 ? "(kJ)" : unit))],
    ],
    ["no per 100g row", [NAMES, UNITS, []]],
    ["a duplicated column", [BASIS, [...NAMES, "Fat"], [...UNITS, "(g)"]]],
    ["a renamed column", [BASIS, NAMES.map((name) => (name === "Food Code" ? "Code" : name)), UNITS]],
  ] as const)("refuses a sheet with %s and writes nothing", async (_label, header) => {
    expect(await importCofid(database.db, [...header, cheddar], "2021")).toMatchObject({
      ok: false,
      error: { code: "unexpected_layout" },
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
  beforeEach(async () => {
    await database.db
      .delete(foodServings)
      .where(
        inArray(
          foodServings.foodId,
          database.db.select({ id: foods.id }).from(foods).where(eq(foods.source, "cofid")),
        ),
      );
    await database.db.delete(foods).where(eq(foods.source, "cofid"));
  });

  const fixture = (name: string) => readFileSync(new URL(`./fixtures/cofid/${name}`, import.meta.url));
  const good = fixture("labelling.xlsx");
  const swapped = fixture("labelling-swapped-units.xlsx");
  const padded = fixture("labelling-padded-code.xlsx");
  const stored = () => database.db.select().from(foods).where(eq(foods.source, "cofid"));

  async function run(
    args: string[],
    input: Buffer | Error,
    editions?: Record<string, string>,
    rows?: Cell[][],
  ) {
    const out: string[] = [];
    const err: string[] = [];
    let parsed = 0;
    const code = await importCommand(args, {
      db: database.db,
      readInput: async () => {
        if (input instanceof Error) throw input;
        return input;
      },
      parseSheet: async (bytes, sheet) => {
        parsed += 1;
        return rows ?? parseSheet(bytes, sheet);
      },
      editions,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out, err, parsed };
  }

  it("knows only the 2021 file, by its SHA-256", () => {
    expect(COFID_EDITIONS).toEqual({
      "26bdd207edf7325b805bde4535d4b0f68fd83f657b4ff3629a5cfa007f015ce1": "2021",
    });
  });

  it("imports a known file through the real reader and prints the counts", async () => {
    const result = await run(["cofid", "-"], good, { [sha256(good)]: "2021" });
    expect(result).toMatchObject({
      code: 0,
      out: ["CoFID 2021: read 3, inserted 3, updated 0, unchanged 0"],
      err: [],
    });
    expect(await stored()).toHaveLength(3);
  });

  it("refuses a file whose hash is not a known edition, before parsing it", async () => {
    const result = await run(["cofid", "/data/other.xlsx"], good);
    expect(result.code).toBe(1);
    expect(result.parsed).toBe(0);
    expect(result.err).toEqual([
      `Refused, nothing imported: /data/other.xlsx (sha256 ${sha256(good)}) is not a known edition of the labelling dataset.`,
    ]);
    expect(await stored()).toEqual([]);
  });

  it("refuses a known file whose kJ and kcal units are swapped, and writes nothing", async () => {
    const result = await run(["cofid", "-"], swapped, { [sha256(swapped)]: "2021" });
    expect(result.code).toBe(1);
    expect(result.err[0]).toMatch(/^Refused, nothing imported: Cell H3 is "\(kcal\)", expected "\(kJ\)"/);
    expect(await stored()).toEqual([]);
  });

  it("reads a padded food code as stored, and refuses it", async () => {
    const rows = await parseSheet(padded, "Labelling dataset");
    expect(rows[3]?.[0]).toBe(" 12-901 ");
    const result = await run(["cofid", "-"], padded, { [sha256(padded)]: "2021" });
    expect(result).toMatchObject({
      code: 1,
      err: [
        "Refused, nothing imported: 1 rows are not valid, so nothing was imported.",
        expect.stringMatching(/^ {2}row 4 \(no code\): invalid_source_id /),
      ],
    });
    expect(await stored()).toEqual([]);
  });

  it("lists the refused rows", async () => {
    const result = await run(["cofid", "-"], good, { [sha256(good)]: "2021" }, [
      ...HEADER,
      cheddar,
      impossible,
    ]);
    expect(result).toMatchObject({
      code: 1,
      err: [
        "Refused, nothing imported: 1 rows are not valid, so nothing was imported.",
        "  row 5 11-904: impossible_values (sugars_above_carbohydrate)",
      ],
    });
    expect(await stored()).toEqual([]);
  });

  it("reports a file it cannot read", async () => {
    expect(
      await run(["cofid", "/data/x.xlsx"], new Error("the input is larger than 20971520 bytes")),
    ).toMatchObject({
      code: 1,
      err: ["Cannot read /data/x.xlsx: the input is larger than 20971520 bytes"],
    });
  });

  it.each([[[]], [["off", "-"]], [["cofid"]], [["cofid", "a", "b"]], [["cofid", "a", "--edition", "2021"]]])(
    "answers 64 with the usage for %j",
    async (args) => {
      expect(await run(args, good)).toMatchObject({
        code: 64,
        err: ["usage: macros import cofid <path-to-xlsx | ->"],
      });
    },
  );
});
