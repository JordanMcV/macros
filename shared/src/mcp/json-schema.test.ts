import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MCP_TOOLS } from "./tools.ts";

// strictRequired is off: `required` inside anyOf and oneOf names properties defined on the parent.
const ajv = new Ajv2020({ strict: true, strictRequired: false });
const key = "req-2026-10-26-0001";

// Inputs the advertised JSON Schema must reject, so a client sees the same contract as the server.
const invalidInputs: Record<string, Array<Record<string, unknown>>> = {
  search_foods: [{}, { query: "oats", barcode: "5099349001102" }],
  log_foods: [
    {
      idempotency_key: key,
      date: "tomorrow",
      meal: "lunch",
      items: [{ food_id: "00000000-0000-4000-8000-0000000000f4", grams: 50 }],
    },
    {
      idempotency_key: key,
      date: "today",
      time_zone: "+01:00",
      meal: "lunch",
      items: [{ food_id: "00000000-0000-4000-8000-0000000000f4", grams: 50 }],
    },
    {
      idempotency_key: key,
      date: "today",
      meal: "lunch",
      items: [{ food_id: "00000000-0000-4000-8000-0000000000f4", grams: 50, millilitres: 50 }],
    },
  ],
  quick_add: [{ idempotency_key: key, date: "Today", meal: "snacks", label: "Cake", energy_kcal: 350 }],
  create_food: [
    { idempotency_key: key, name: "Bar", values_per: "serving", nutrients: { energy_kcal: 200 } },
    {
      idempotency_key: key,
      name: "Bar",
      values_per: "100g",
      nutrients: { energy_kcal: 200 },
      servings: [{ label: "1 bar" }],
    },
    { idempotency_key: key, name: "Bar", values_per: "100g", nutrients: { protein_g: 10 } },
  ],
  update_entry: [
    { idempotency_key: key, entry_id: "00000000-0000-4000-8000-0000000000e1", version: 3 },
    { idempotency_key: key, entry_id: "00000000-0000-4000-8000-0000000000e1", version: 3, quick_add: {} },
  ],
  delete_entries: [
    {
      idempotency_key: key,
      entry_ids: ["00000000-0000-4000-8000-0000000000e1", "00000000-0000-4000-8000-0000000000e1"],
    },
  ],
  copy_meal: [{ idempotency_key: key, from_date: "tomorrow", to_date: "today" }],
  set_day: [{ idempotency_key: key, date: "today" }],
  undo: [
    { idempotency_key: key },
    { idempotency_key: key, operation_id: "00000000-0000-4000-8000-0000000000A1" },
  ],
  get_day: [{ date: "2026-10-26", time_zone: "europe dublin" }, { date: "26-10-2026" }],
  get_summary: [{ from: "tomorrow", to: "today" }],
  list_saved_meals: [
    { name: "x", saved_meal_ids: ["00000000-0000-4000-8000-0000000000b1"] },
    { saved_meal_ids: [] },
  ],
  log_saved_meal: [
    {
      idempotency_key: key,
      saved_meal_id: "00000000-0000-4000-8000-0000000000b1",
      date: "today",
      diary_meal: "lunch",
    },
  ],
  create_saved_meal: [
    { idempotency_key: key, name: "Lunch" },
    { idempotency_key: key, name: "Lunch", from_date: "today" },
    {
      idempotency_key: key,
      name: "Lunch",
      from_date: "today",
      diary_meal: "lunch",
      items: [{ food_id: "00000000-0000-4000-8000-0000000000f1", grams: 50 }],
    },
    {
      idempotency_key: key,
      name: "Lunch",
      time_zone: "UTC",
      items: [{ food_id: "00000000-0000-4000-8000-0000000000f1", grams: 50 }],
    },
  ],
};

const validInputs: Record<string, Record<string, unknown>> = {
  search_foods: { query: "brennans wholemeal" },
  log_foods: {
    idempotency_key: key,
    date: "2026-10-26",
    time_zone: "America/Argentina/Buenos_Aires",
    meal: "lunch",
    items: [
      {
        food_id: "00000000-0000-4000-8000-0000000000f1",
        serving_id: "00000000-0000-4000-8000-0000000000c1",
        count: 2,
      },
      { food_id: "00000000-0000-4000-8000-0000000000f2", millilitres: 330 },
    ],
  },
  quick_add: {
    idempotency_key: key,
    date: "yesterday",
    meal: "snacks",
    label: "Office cake",
    energy_kcal: 350,
  },
  create_food: {
    idempotency_key: key,
    name: "Protein bar",
    values_per: "serving",
    serving: { label: "1 bar (35 g)", grams: 35 },
    nutrients: { energy_kj: 600 },
  },
  update_entry: {
    idempotency_key: key,
    entry_id: "00000000-0000-4000-8000-0000000000e1",
    version: 3,
    meal: "dinner",
  },
  delete_entries: {
    idempotency_key: key,
    entry_ids: ["00000000-0000-4000-8000-0000000000e1", "00000000-0000-4000-8000-0000000000e2"],
  },
  copy_meal: { idempotency_key: key, from_date: "yesterday", to_date: "today" },
  set_day: { idempotency_key: key, date: "2026-10-26", notes: null },
  undo: { idempotency_key: key, operation_id: "00000000-0000-4000-8000-0000000000a1" },
  get_day: { date: "today", time_zone: "UTC" },
  get_summary: { from: "2026-10-01", to: "2026-10-31", time_zone: "Etc/GMT+1" },
  list_saved_meals: { saved_meal_ids: ["00000000-0000-4000-8000-0000000000b1"] },
  log_saved_meal: {
    idempotency_key: key,
    saved_meal_id: "00000000-0000-4000-8000-0000000000b1",
    version: 1,
    date: "today",
    time_zone: "Europe/Dublin",
    diary_meal: "dinner",
  },
  create_saved_meal: {
    idempotency_key: key,
    name: "Usual dinner",
    from_date: "2026-10-26",
    diary_meal: "dinner",
  },
};

describe("advertised JSON Schema", () => {
  it.each(MCP_TOOLS.map((tool) => [tool.name, tool] as const))("round-trips %s", (name, tool) => {
    const validate = ajv.compile(z.toJSONSchema(tool.inputSchema, { io: "input" }));
    const valid = validInputs[name];
    expect(validate(valid), JSON.stringify(validate.errors)).toBe(true);
    expect(tool.inputSchema.safeParse(valid).success).toBe(true);
    for (const invalid of invalidInputs[name] ?? []) {
      expect(validate(invalid), JSON.stringify(invalid)).toBe(false);
      expect(tool.inputSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it.each(MCP_TOOLS.map((tool) => [tool.name, tool] as const))(
    "compiles the %s output schema",
    (_name, tool) => {
      expect(() => ajv.compile(z.toJSONSchema(tool.outputSchema))).not.toThrow();
    },
  );

  it("covers every tool", () => {
    expect(Object.keys(invalidInputs).sort()).toEqual(MCP_TOOLS.map((tool) => tool.name).sort());
  });

  // JSON Schema cannot express these, so only the server checks them: whether a zone exists, and
  // get_summary's range order and length.
  it.each([
    ["get_day", { date: "today", time_zone: "Moon/Base" }],
    ["get_summary", { from: "2026-10-31", to: "2026-10-01" }],
    ["get_summary", { from: "2025-01-01", to: "2026-10-31" }],
  ])("leaves %s %j to the runtime check", (name, input) => {
    const tool = MCP_TOOLS.find((candidate) => candidate.name === name);
    expect(tool && ajv.compile(z.toJSONSchema(tool.inputSchema, { io: "input" }))(input)).toBe(true);
    expect(tool?.inputSchema.safeParse(input).success).toBe(false);
  });

  it.each(["GMT", "CET", "Eire", "UTC", "EST5EDT", "GB-Eire", "Etc/GMT+1"])(
    "accepts the single or multi-segment zone %s in both schemas",
    (zone) => {
      const tool = MCP_TOOLS.find((candidate) => candidate.name === "get_day");
      const input = { date: "today", time_zone: zone };
      expect(tool && ajv.compile(z.toJSONSchema(tool.inputSchema, { io: "input" }))(input)).toBe(true);
      expect(tool?.inputSchema.safeParse(input).success).toBe(true);
    },
  );
});
