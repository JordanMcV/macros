import { randomUUID } from "node:crypto";
import { normaliseSearchText } from "@macros/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collectExport, csvCell, renderExport } from "../src/accounts/export.ts";
import { foods, user, userProfiles } from "../src/db/schema.ts";
import { diaryService } from "../src/diary/service.ts";
import { foodService } from "../src/foods/service.ts";
import { goalService } from "../src/goals/service.ts";
import type { UserScope } from "../src/repository/index.ts";
import { savedMealService } from "../src/saved-meals/service.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";

let keyCounter = 0;
const key = () => `export-key-${String(++keyCounter).padStart(6, "0")}`;

function ok<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) {
    throw new Error(`Expected success, got ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

describe.skipIf(!testDatabaseKind)(`account export of the diary (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  type Person = {
    scope: UserScope;
    foodId: string;
    entryId: string;
    savedMealIds: string[];
    itemIds: string[];
  };
  const person = (): Person => ({
    scope: { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null },
    foodId: "",
    entryId: "",
    savedMealIds: [],
    itemIds: [],
  });
  const people: Record<"alice" | "bob", Person> = { alice: person(), bob: person() };

  beforeAll(async () => {
    database = await startTestDatabase();
    const { db } = database;
    const [bread] = await db
      .insert(foods)
      .values({
        kind: "synced",
        source: "off",
        sourceId: randomUUID(),
        sourceRevision: "1",
        normaliserVersion: 1,
        name: "Wholemeal bread",
        basis: "mass",
        energyKcal: 238,
        visibility: "public",
        searchText: normaliseSearchText("Wholemeal bread"),
      })
      .returning();
    for (const [name, person] of Object.entries(people)) {
      const { scope } = person;
      await db.insert(user).values({ id: scope.userId, name, email: `${scope.userId}@users.macros.invalid` });
      await db
        .insert(userProfiles)
        .values({ userId: scope.userId, displayName: name, timeZone: "Europe/Dublin" });
      const deps = { db, scope, timeZone: "Europe/Dublin" };
      const diary = diaryService({ ...deps, now: () => new Date("2026-10-26T12:00:00Z") });
      const created = ok(
        await foodService({ ...deps, now: () => new Date() }).createFood({
          idempotency_key: key(),
          name: `=HYPERLINK("http://evil.example","${name}")`,
          values_per: "serving",
          serving: { label: "+1 bar", grams: 35 },
          nutrients: { energy_kcal: 200 },
        }),
      );
      person.foodId = created.food.food_id;
      const logged = ok(
        await diary.logFoods({
          idempotency_key: key(),
          date: "2026-10-26",
          meal: "lunch",
          items: [
            { food_id: bread?.id ?? "", grams: 50 },
            {
              food_id: created.food.food_id,
              serving_id: created.food.servings[0]?.serving_id ?? "",
              count: 1,
            },
          ],
        }),
      );
      person.entryId = logged.items[0]?.entry_id ?? "";
      ok(await diary.deleteEntries({ idempotency_key: key(), entry_ids: [logged.items[1]?.entry_id ?? ""] }));
      ok(await diary.setDay({ idempotency_key: key(), date: "2026-10-26", water_ml: 1250, notes: "@note" }));
      const meals = savedMealService({ ...deps, now: () => new Date() });
      for (const mealName of [`${name}'s breakfast`, `=${name}'s old lunch`]) {
        const saved = ok(
          await meals.create({
            idempotency_key: key(),
            name: mealName,
            items: [
              { food_id: bread?.id ?? "", grams: 50 },
              {
                food_id: person.foodId,
                serving_id: created.food.servings[0]?.serving_id ?? "",
                count: 2,
              },
            ],
          }),
        );
        person.savedMealIds.push(saved.saved_meal.saved_meal_id);
        person.itemIds.push(...saved.saved_meal.items.map((item) => item.item_id));
      }
      ok(await meals.delete(person.savedMealIds[1] ?? "", { version: 1 }));
      ok(
        await goalService(deps).set({
          idempotency_key: key(),
          effective_from: "2026-10-01",
          energy_kcal: 2000,
        }),
      );
    }
  }, 120_000);
  afterAll(() => database?.close());

  it("exports the user's entries with snapshots, day records, goals, and custom foods with servings", async () => {
    const data = await collectExport(database.db, people.alice.scope.userId);
    expect(data.diary_entries).toHaveLength(2);
    expect(data.diary_entries?.find((row) => row.id === people.alice.entryId)).toMatchObject({
      local_date: "2026-10-26",
      quantity: 50,
      quantity_unit: "g",
      basis_snapshot: { basis: "mass", grams_per_ml: null },
      conversion: { via: "direct", grams_per_ml: null },
      deleted_at: null,
    });
    expect(data.diary_entries?.filter((row) => row.deleted_at !== null)).toHaveLength(1);
    expect(data.day_records).toMatchObject([{ local_date: "2026-10-26", water_ml: 1250, notes: "@note" }]);
    expect(data.goals).toMatchObject([{ effective_from: "2026-10-01", energy_kcal: 2000 }]);
    expect(data.custom_foods).toMatchObject([{ id: people.alice.foodId, basis: "mass" }]);
    expect(data.custom_food_servings).toMatchObject([
      { food_id: people.alice.foodId, label: "+1 bar", grams: 35 },
    ]);
  });

  it("exports saved meals, deleted ones too, and their items through the owned parent", async () => {
    const data = await collectExport(database.db, people.alice.scope.userId);
    const [kept, deleted] = people.alice.savedMealIds;
    expect(data.saved_meals).toEqual([
      expect.objectContaining({ id: kept, name: "alice's breakfast", version: 1, deleted_at: null }),
      expect.objectContaining({
        id: deleted,
        name: "=alice's old lunch",
        version: 2,
        deleted_at: expect.any(Date),
      }),
    ]);
    expect(data.saved_meal_items?.map((row) => row.id)).toEqual(people.alice.itemIds);
    expect(data.saved_meal_items?.[1]).toEqual({
      id: people.alice.itemIds[1],
      saved_meal_id: kept,
      position: 1,
      food_id: people.alice.foodId,
      serving_id: expect.any(String),
      quantity: 2,
      quantity_unit: "serving",
      food_revision: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    const csv = renderExport(data, "csv");
    expect(csv).toContain(`saved_meal_items,${people.alice.itemIds[0]},`);
    expect(csv).toContain(`saved_meals,${deleted},`);
    expect(csv).not.toContain(",=alice");
  });

  it("never includes another user's data", async () => {
    const text = renderExport(await collectExport(database.db, people.alice.scope.userId), "json");
    expect(text).not.toContain(people.bob.scope.userId);
    expect(text).not.toContain(people.bob.foodId);
    expect(text).not.toContain(people.bob.entryId);
    for (const id of [...people.bob.savedMealIds, ...people.bob.itemIds]) {
      expect(text).not.toContain(id);
    }
    expect(text).not.toContain('"bob"');
  });

  it("carries no credentials", async () => {
    const text = renderExport(await collectExport(database.db, people.alice.scope.userId), "json");
    expect(text).not.toMatch(
      /"(public_key|credential_id|token|password|code_hash|request_hash|idempotency_key)"/,
    );
  });

  it("renders every section as csv with escaped cells", async () => {
    const csv = renderExport(await collectExport(database.db, people.alice.scope.userId), "csv");
    const sections = csv
      .trim()
      .split("\r\n")
      .slice(1)
      .map((line) => line.split(",")[0]);
    for (const section of [
      "diary_entries",
      "day_records",
      "goals",
      "custom_foods",
      "custom_food_servings",
      "saved_meals",
      "saved_meal_items",
    ]) {
      expect(sections).toContain(section);
    }
    // Cells that begin with a formula character are prefixed with an apostrophe.
    const records = csv
      .split("\r\n")
      .filter((line) => line.startsWith("goals,") || line.startsWith("day_records,"));
    expect(records.every((line) => !/,[=+\-@]/.test(line.replace(/"[^"]*"/g, "")))).toBe(true);
  });

  it.each([
    ["=1+1", "'=1+1"],
    ["+44 1234", "'+44 1234"],
    ["-5", "'-5"],
    ["@SUM(A1)", "'@SUM(A1)"],
    ["\tcmd", "'\tcmd"],
    ['=HYPERLINK("x")', `"'=HYPERLINK(""x"")"`],
    ["plain", "plain"],
  ])("escapes the csv cell %j", (value, expected) => {
    expect(csvCell(value)).toBe(expected);
  });

  it("escapes formula characters in the id and date columns of a rendered csv", () => {
    const csv = renderExport({ custom: [{ id: "=cmd()", created_at: "@now" }] }, "csv");
    expect(csv.split("\r\n")[1]?.startsWith("custom,'=cmd(),'@now,")).toBe(true);
  });
});
