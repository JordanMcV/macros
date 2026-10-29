import { describe, expect, it } from "vitest";
import {
  copyMeal,
  createFood,
  deleteEntries,
  getDay,
  getSummary,
  logFoods,
  MCP_TOOLS,
  quickAdd,
  searchFoods,
  setDay,
  undo,
  updateEntry,
} from "./tools.ts";

const key = "req-2026-10-26-0001";

const validInputs: Record<string, Record<string, unknown>> = {
  search_foods: { query: "brennans wholemeal" },
  log_foods: {
    idempotency_key: key,
    date: "2026-10-26",
    meal: "lunch",
    items: [
      {
        food_id: "00000000-0000-4000-8000-0000000000f1",
        serving_id: "00000000-0000-4000-8000-0000000000c1",
        count: 2,
      },
      {
        food_id: "00000000-0000-4000-8000-0000000000f2",
        serving_id: "00000000-0000-4000-8000-0000000000c2",
        count: 1,
        food_revision: "001792700000.0000000112",
      },
    ],
  },
  quick_add: { idempotency_key: key, date: "today", meal: "snacks", label: "Office cake", energy_kcal: 350 },
  create_food: {
    idempotency_key: key,
    name: "Seeded sourdough",
    values_per: "100g",
    nutrients: { energy_kcal: 260, protein_g: 10, salt_g: 1.1 },
    servings: [{ label: "1 slice", grams: 45 }],
  },
  update_entry: {
    idempotency_key: key,
    entry_id: "00000000-0000-4000-8000-0000000000e1",
    version: 3,
    quantity: { grams: 60 },
  },
  delete_entries: {
    idempotency_key: key,
    entry_ids: ["00000000-0000-4000-8000-0000000000e1", "00000000-0000-4000-8000-0000000000e2"],
  },
  copy_meal: { idempotency_key: key, from_date: "yesterday", to_date: "today", meal: "breakfast" },
  set_day: { idempotency_key: key, date: "2026-10-26", water_ml: 1250 },
  undo: { idempotency_key: key, operation_id: "00000000-0000-4000-8000-0000000000a1" },
  get_day: { date: "2026-10-26", time_zone: "Europe/Dublin" },
  get_summary: { from: "2026-10-01", to: "2026-10-31" },
};

function accepts(schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown): boolean {
  return schema.safeParse(value).success;
}

describe("MCP_TOOLS", () => {
  it("defines the 11 release 1 tools once each", () => {
    expect(MCP_TOOLS.map((tool) => tool.name).sort()).toEqual(Object.keys(validInputs).sort());
  });

  it.each(MCP_TOOLS.map((tool) => [tool.name, tool] as const))("accepts a valid %s input", (name, tool) => {
    expect(accepts(tool.inputSchema, validInputs[name])).toBe(true);
  });

  const writes = MCP_TOOLS.filter((tool) => tool.scope === "macros:write");
  const reads = MCP_TOOLS.filter((tool) => tool.scope === "macros:read");

  it("splits tools into the read and write scopes", () => {
    expect(reads.map((tool) => tool.name).sort()).toEqual(["get_day", "get_summary", "search_foods"]);
    expect(writes).toHaveLength(8);
  });

  it.each(writes.map((tool) => [tool.name, tool] as const))(
    "requires idempotency_key on %s",
    (name, tool) => {
      const { idempotency_key: _key, ...withoutKey } = validInputs[name] ?? {};
      expect(accepts(tool.inputSchema, withoutKey)).toBe(false);
      expect(tool.description).toContain("idempotency_key");
    },
  );

  it("does not take idempotency_key on read tools", () => {
    for (const tool of reads) {
      expect(accepts(tool.inputSchema, { ...validInputs[tool.name], idempotency_key: key })).toBe(false);
    }
  });

  it("marks reads read-only and follows SDD 13.1 for destructive writes", () => {
    for (const tool of reads) {
      expect(tool.annotations.readOnlyHint).toBe(true);
    }
    const destructive = writes.filter((tool) => tool.annotations.destructiveHint).map((tool) => tool.name);
    expect(destructive.sort()).toEqual(["delete_entries", "set_day", "undo", "update_entry"]);
  });

  it("tells the model to search first and ask when results differ", () => {
    for (const tool of [searchFoods, logFoods]) {
      expect(tool.description).toContain("Call search_foods first");
      expect(tool.description).toContain("brand, variant, or pack size");
    }
  });

  it("tells the model to prefer explicit ISO dates on every dated tool", () => {
    for (const tool of [logFoods, quickAdd, updateEntry, copyMeal, setDay, getDay, getSummary]) {
      expect(tool.description).toContain("Prefer an explicit ISO date");
    }
  });

  it("rejects unknown fields on every tool", () => {
    for (const tool of MCP_TOOLS) {
      expect(accepts(tool.inputSchema, { ...validInputs[tool.name], extra: true })).toBe(false);
    }
  });
});

describe("search_foods", () => {
  it.each([{ barcode: "5099349001102" }, { query: "oats", limit: 5 }])("accepts %j", (input) => {
    expect(accepts(searchFoods.inputSchema, input)).toBe(true);
  });

  it.each([
    {},
    { query: "oats", barcode: "5099349001102" },
    { query: "" },
    { barcode: "50993-49" },
    { query: "x", limit: 21 },
  ])("rejects %j", (input) => {
    expect(accepts(searchFoods.inputSchema, input)).toBe(false);
  });

  it("bounds untrusted names in results", () => {
    const food = {
      food_id: "00000000-0000-4000-8000-0000000000f3",
      name: "x".repeat(201),
      brand: null,
      barcode: null,
      basis: "mass",
      per_100: Object.fromEntries(
        [
          "energy_kcal",
          "energy_kj",
          "fat_g",
          "saturates_g",
          "carbohydrate_g",
          "sugars_g",
          "fibre_g",
          "protein_g",
          "salt_g",
        ].map((nutrient) => [nutrient, null]),
      ),
      servings: [],
      source: "off",
      source_revision: null,
      food_revision: "0123456789abcdef0123456789abcdef",
      preparation: "as_sold",
      quality_notes: [],
      logged_before: false,
    };
    expect(accepts(searchFoods.outputSchema, { foods: [food] })).toBe(false);
    expect(accepts(searchFoods.outputSchema, { foods: [{ ...food, name: "Porridge oats" }] })).toBe(true);
  });
});

describe("log_foods", () => {
  const valid = validInputs.log_foods ?? {};
  const item = { food_id: "00000000-0000-4000-8000-0000000000f1", grams: 50 };

  it("accepts 1 to 20 items", () => {
    expect(accepts(logFoods.inputSchema, { ...valid, items: [item] })).toBe(true);
    expect(accepts(logFoods.inputSchema, { ...valid, items: Array(20).fill(item) })).toBe(true);
  });

  it.each([
    ["no items", { items: [] }],
    ["21 items", { items: Array(21).fill(item) }],
    [
      "a mixed quantity",
      { items: [{ food_id: "00000000-0000-4000-8000-0000000000f4", grams: 100, millilitres: 100 }] },
    ],
    [
      "330 servings",
      {
        items: [
          {
            food_id: "00000000-0000-4000-8000-0000000000f4",
            serving_id: "00000000-0000-4000-8000-0000000000c2",
            count: 330,
          },
        ],
      },
    ],
    ["over 5,000 g", { items: [{ food_id: "00000000-0000-4000-8000-0000000000f4", grams: 5001 }] }],
    ["no food id", { items: [{ grams: 50 }] }],
    ["an unknown meal", { meal: "brunch" }],
    ["an invalid date", { date: "2026-02-30" }],
    ["an offset time zone", { time_zone: "+01:00" }],
  ])("rejects %s", (_label, change) => {
    expect(accepts(logFoods.inputSchema, { ...valid, ...change })).toBe(false);
  });
});

describe("quick_add", () => {
  it("rejects missing energy and negative macros", () => {
    const { energy_kcal: _energy, ...noEnergy } = validInputs.quick_add ?? {};
    expect(accepts(quickAdd.inputSchema, noEnergy)).toBe(false);
    expect(accepts(quickAdd.inputSchema, { ...validInputs.quick_add, protein_g: -1 })).toBe(false);
    expect(accepts(quickAdd.inputSchema, { ...validInputs.quick_add, label: "" })).toBe(false);
  });
});

describe("create_food", () => {
  const valid = validInputs.create_food ?? {};

  it("accepts values per serving with the serving size", () => {
    expect(
      accepts(createFood.inputSchema, {
        ...valid,
        values_per: "serving",
        serving: { label: "1 bar (35 g)", grams: 35 },
      }),
    ).toBe(true);
  });

  it.each([
    ["per serving without a serving", { values_per: "serving" }],
    ["a serving without an amount", { servings: [{ label: "1 slice" }] }],
    ["no energy", { nutrients: { protein_g: 10 } }],
    ["a negative value", { nutrients: { energy_kcal: 100, fat_g: -1 } }],
    ["an unknown nutrient", { nutrients: { energy_kcal: 100, alcohol_g: 5 } }],
    ["a short barcode", { barcode: "123" }],
  ])("rejects %s", (_label, change) => {
    expect(accepts(createFood.inputSchema, { ...valid, ...change })).toBe(false);
  });
});

describe("update_entry", () => {
  it("needs at least one change and a version", () => {
    expect(
      accepts(updateEntry.inputSchema, {
        idempotency_key: key,
        entry_id: "00000000-0000-4000-8000-0000000000e1",
        version: 3,
      }),
    ).toBe(false);
    expect(
      accepts(updateEntry.inputSchema, {
        idempotency_key: key,
        entry_id: "00000000-0000-4000-8000-0000000000e1",
        meal: "dinner",
      }),
    ).toBe(false);
    expect(
      accepts(updateEntry.inputSchema, {
        idempotency_key: key,
        entry_id: "00000000-0000-4000-8000-0000000000e1",
        version: 3,
        date: "yesterday",
      }),
    ).toBe(true);
  });
});

describe("delete_entries", () => {
  it("rejects duplicate and missing ids", () => {
    expect(
      accepts(deleteEntries.inputSchema, {
        idempotency_key: key,
        entry_ids: ["00000000-0000-4000-8000-0000000000e1", "00000000-0000-4000-8000-0000000000e1"],
      }),
    ).toBe(false);
    expect(accepts(deleteEntries.inputSchema, { idempotency_key: key, entry_ids: [] })).toBe(false);
  });
});

describe("set_day", () => {
  it("needs at least one value and allows clearing notes", () => {
    expect(accepts(setDay.inputSchema, { idempotency_key: key, date: "today" })).toBe(false);
    expect(accepts(setDay.inputSchema, { idempotency_key: key, date: "today", notes: null })).toBe(true);
    expect(accepts(setDay.inputSchema, { idempotency_key: key, date: "today", completed: true })).toBe(true);
    expect(
      accepts(setDay.inputSchema, { idempotency_key: key, date: "today", notes: "x".repeat(2001) }),
    ).toBe(false);
  });
});

describe("undo", () => {
  it("needs an operation id", () => {
    expect(accepts(undo.inputSchema, { idempotency_key: key })).toBe(false);
  });
});

describe("get_summary", () => {
  it.each([
    { from: "2026-10-31", to: "2026-10-01" },
    { from: "2025-01-01", to: "2026-10-31" },
  ])("rejects the range %j", (input) => {
    expect(accepts(getSummary.inputSchema, input)).toBe(false);
  });

  it("accepts relative dates", () => {
    expect(accepts(getSummary.inputSchema, { from: "yesterday", to: "today" })).toBe(true);
  });
});

describe("get_day", () => {
  it("bounds untrusted notes in the result", () => {
    const shape = getDay.outputSchema.shape;
    expect(shape.notes.safeParse("x".repeat(2001)).success).toBe(false);
    expect(shape.notes.safeParse(null).success).toBe(true);
  });
});

describe("undo output", () => {
  it("allows as many affected days as delete_entries", () => {
    const totals = {
      entries: 0,
      nutrients: Object.fromEntries(
        [
          "energy_kcal",
          "energy_kj",
          "fat_g",
          "saturates_g",
          "carbohydrate_g",
          "sugars_g",
          "fibre_g",
          "protein_g",
          "salt_g",
        ].map((nutrient) => [nutrient, { kind: "complete", value: 0 }]),
      ),
    };
    const days = Array.from({ length: 50 }, (_, index) => ({
      date: `2026-08-${String((index % 28) + 1).padStart(2, "0")}`,
      totals,
      remaining: null,
    }));
    const result = {
      operation_id: "00000000-0000-4000-8000-0000000000a2",
      date: "2026-10-26",
      time_zone: "Europe/Dublin",
      items: [],
      days,
      undone_operation_id: "00000000-0000-4000-8000-0000000000a1",
    };
    expect(undo.outputSchema.safeParse(result).success).toBe(true);
    expect(undo.outputSchema.safeParse({ ...result, days: [...days, days[0]] }).success).toBe(false);
  });
});

describe("ids", () => {
  it.each([
    [
      "update_entry",
      updateEntry,
      { idempotency_key: "req-2026-10-26-0001", entry_id: "e_1", version: 1, meal: "lunch" },
    ],
    ["undo", undo, { idempotency_key: "req-2026-10-26-0001", operation_id: "not-a-uuid" }],
    [
      "delete_entries",
      deleteEntries,
      { idempotency_key: "req-2026-10-26-0001", entry_ids: ["1; drop table"] },
    ],
    [
      "log_foods",
      logFoods,
      {
        idempotency_key: "req-2026-10-26-0001",
        date: "today",
        meal: "lunch",
        items: [{ food_id: "x", grams: 1 }],
      },
    ],
  ] as const)("refuses a malformed id in %s", (_name, tool, input) => {
    expect(tool.inputSchema.safeParse(input).success).toBe(false);
  });

  it("accepts lowercase UUIDs only, as the database writes them", () => {
    expect(
      undo.inputSchema.safeParse({
        idempotency_key: "req-2026-10-26-0001",
        operation_id: "00000000-0000-4000-8000-0000000000a1",
      }).success,
    ).toBe(true);
    expect(
      undo.inputSchema.safeParse({
        idempotency_key: "req-2026-10-26-0001",
        operation_id: "00000000-0000-4000-8000-0000000000A1",
      }).success,
    ).toBe(false);
    const id = "00000000-0000-4000-8000-0000000000e1";
    expect(
      deleteEntries.inputSchema.safeParse({
        idempotency_key: "req-2026-10-26-0001",
        entry_ids: [id, id.toUpperCase()],
      }).success,
    ).toBe(false);
  });
});
