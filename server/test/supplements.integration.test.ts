import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { localDate } from "@macros/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collectExport, renderExport } from "../src/accounts/export.ts";
import { parseSupplementLabel } from "../src/supplements/label.ts";
import { identify, scaleNutrients } from "../src/supplements/nutrients.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { appRequest, fixtureMetadataFetch, linkApp, seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

const calcium = {
  name: "Calcium, magnesium, D3",
  brand: "Boots",
  form: "tablet",
  dose_count: 1,
  every_day: true,
  label_count: 2,
  nutrients: [
    { name: "Vitamin D3", amount: 10, unit: "µg", nrv_percent: 200 },
    { name: "Calcium", amount: 800, unit: "mg", nrv_percent: 100 },
    { name: "Glucosamine sulphate", amount: 500, unit: "mg", nrv_percent: null },
  ],
};

describe("supplement nutrients", () => {
  it("knows a nutrient by any of its label names, and never by a part of a name", () => {
    expect(identify("Vitamin D3")).toEqual({ key: "vitamin_d", name: "Vitamin D" });
    expect(identify("Thiamin (Vitamin B1)")).toEqual({ key: "thiamin", name: "Vitamin B1" });
    expect(identify("Vitamin B1 (Thiamin)*").key).toBe("thiamin");
    expect(identify("FOLIC ACID").key).toBe("folate");
    expect(identify("Sodium hyaluronate")).toEqual({ key: null, name: "Sodium hyaluronate" });
  });

  it("scales amounts and percentages from the label's count to the dose", () => {
    const [scaled] = scaleNutrients(
      [{ key: "vitamin_c", name: "Vitamin C", amount: 0.3, unit: "g", nrv_percent: 375 }],
      3,
      1,
    );
    expect(scaled).toMatchObject({ amount: 0.9, nrv_percent: 1125 });
  });
});

describe("supplement label parsing", () => {
  it("reads units, thousands, and percentages, and names the rows it cannot use", () => {
    const reading = parseSupplementLabel({
      name: "Multi",
      brand: null,
      form: "Tablet",
      amounts_for: 2,
      nutrients: [
        { name: "Vitamin C", amount: "1,000", unit: "mg", nrv_percent: "1,250%" },
        { name: "Copper", amount: "0,5", unit: "mg", nrv_percent: 50 },
        { name: "Niacin", amount: 20, unit: "mg NE", nrv_percent: 125 },
        { name: "Biotin", amount: 63, unit: "mcg", nrv_percent: null },
        { name: "Vitamin D3", amount: 1000, unit: "IU", nrv_percent: null },
        { name: "Lactobacillus", amount: 10, unit: "billion CFU", nrv_percent: null },
        { name: "& Fish Body Oil", amount: 499, unit: "mg", nrv_percent: null },
        { name: "providing EPA & DHA", amount: 187, unit: "mg", nrv_percent: null },
      ],
    });
    expect(reading).toMatchObject({ form: null, label_count: 2 });
    expect(reading?.nutrients.map((n) => [n.key, n.amount, n.unit, n.nrv_percent])).toEqual([
      ["vitamin_c", 1000, "mg", 1250],
      ["copper", 0.5, "mg", 50],
      ["niacin", 20, "mg", 125],
      ["biotin", 63, "µg", null],
      [null, 499, "mg", null],
      [null, 187, "mg", null],
    ]);
    expect(reading?.nutrients.slice(-2).map((n) => n.name)).toEqual(["Fish Body Oil", "EPA & DHA"]);
    expect(reading?.not_read).toEqual(["Vitamin D3", "Lactobacillus"]);
  });

  it("is null without a usable amount", () => {
    for (const answer of [null, {}, { nutrients: [] }, { nutrients: [{ name: "Zinc", amount: null }] }])
      expect(parseSupplementLabel(answer)).toBeNull();
  });
});

describe.skipIf(!testDatabaseKind)(`supplements (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let modelRequests: any[] = [];
  let modelAnswer: unknown;
  const model = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      modelRequests.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(modelAnswer) } }] }));
    });
  });

  beforeAll(async () => {
    database = await startTestDatabase();
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    stack = await startStack(
      database.db,
      {
        OPENROUTER_API_KEY: "test-key",
        ASSISTANT_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
        ASSISTANT_WEB: "off",
      },
      { fetchClientMetadataResource: fixtureMetadataFetch().fetch },
    );
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    model.closeAllConnections();
    model.close();
    await database?.close();
  });

  async function linked() {
    const { userId, authenticator } = await seedUser(database.db);
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    const { token } = await linkApp(stack.publicApp, browser, authenticator);
    const app = (method: string, path: string, body?: unknown) =>
      appRequest(stack.publicApp, token, path, { method, body });
    const save = async (values: Record<string, unknown> = {}, id: string = randomUUID()) => {
      const res = await app("PUT", `/api/supplements/${id}`, { ...calcium, ...values });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return id;
    };
    const day = async (date: string) => (await app("GET", `/api/supplements/days/${date}`)).body;
    const take = (date: string, ids: string[]) =>
      app("POST", `/api/supplements/days/${date}/take`, { supplement_ids: ids });
    const untake = (date: string, ids: string[]) =>
      app("POST", `/api/supplements/days/${date}/untake`, { dose_ids: ids });
    const today = (await day("2026-01-01")).time_zone as string;
    return { userId, app, save, day, take, untake, today: localDate(new Date(), today) };
  }

  it("creates once for a repeated request, and replaces the values on an edit", async () => {
    const { app, save, day } = await linked();
    const id = await save();
    await save({}, id);
    await save({ name: "Calcium", brand: null, every_day: false }, id);
    const { supplements } = await day("2026-12-01");
    expect(supplements).toHaveLength(1);
    expect(supplements[0]).toMatchObject({
      supplement_id: id,
      name: "Calcium",
      brand: null,
      every_day: false,
      nutrients: [{ key: "vitamin_d", name: "Vitamin D" }, { key: "calcium" }, { key: null }],
    });
    for (const bad of [
      { name: " " },
      { dose_count: 0 },
      { dose_count: 1.5 },
      { form: "pill" },
      { nutrients: [{ name: "Zinc", amount: 0, unit: "mg", nrv_percent: null }] },
      { nutrients: [{ name: "Zinc", amount: 5, unit: "IU", nrv_percent: null }] },
    ])
      expect((await app("PUT", `/api/supplements/${id}`, { ...calcium, ...bad })).status).toBe(400);
  });

  it("logs a dose once a day with the amounts of the dose, and removes it", async () => {
    const { save, day, take, untake, today } = await linked();
    const id = await save();
    expect((await take(today, [id])).status).toBe(200);
    const taken = (await take(today, [id])).body;
    expect(taken.doses).toHaveLength(1);
    expect(taken.doses[0]).toMatchObject({
      supplement_id: id,
      dose_count: 1,
      nutrients: [
        { key: "vitamin_d", amount: 5, unit: "µg", nrv_percent: 100 },
        { amount: 400, nrv_percent: 50 },
        { amount: 250, nrv_percent: null },
      ],
    });
    expect(Date.now() - Date.parse(taken.doses[0].taken_at)).toBeLessThan(60_000);

    const past = (await take("2026-02-01", [id])).body;
    expect(past.doses[0].taken_at).toBeNull();
    // The wrong date leaves the dose alone.
    await untake("2026-02-02", [past.doses[0].dose_id]);
    expect((await day("2026-02-01")).doses).toHaveLength(1);
    expect((await untake("2026-02-01", [past.doses[0].dose_id])).body.doses).toEqual([]);
    expect((await day(today)).doses).toHaveLength(1);
  });

  it("keeps a logged dose as it was when the supplement changes or goes", async () => {
    const { app, save, day, take } = await linked();
    const id = await save();
    const before = (await take("2026-03-01", [id])).body.doses;
    await save({ name: "Other", dose_count: 2 }, id);
    expect((await day("2026-03-01")).doses).toEqual(before);
    expect((await app("DELETE", `/api/supplements/${id}`, {})).status).toBe(204);
    expect((await app("DELETE", `/api/supplements/${id}`, {})).status).toBe(204);
    const after = await day("2026-03-01");
    expect(after.supplements).toEqual([]);
    expect(after.doses).toEqual([{ ...before[0], supplement_id: null }]);
    expect((await take("2026-03-02", [id])).body).toEqual({ error: "supplement_not_found" });
  });

  it("reads the doses of several dates, and reports the dates to the Health sync", async () => {
    const { app, save, take } = await linked();
    const id = await save();
    const since = (await app("GET", "/api/diary/changes")).body.now;
    for (const date of ["2026-04-01", "2026-04-02", "2026-04-03"]) await take(date, [id]);
    const res = await app("GET", "/api/supplements/doses?dates=2026-04-01,2026-04-03");
    expect(res.body.doses.map((dose: { date: string }) => dose.date)).toEqual(["2026-04-01", "2026-04-03"]);
    const dates = ["2026-04-01", "2026-04-02", "2026-04-03"];
    expect((await app("GET", "/api/diary/changes")).body.dates).toEqual(dates);
    expect((await app("GET", `/api/diary/changes?since=${since}`)).body.dates).toEqual(dates);
    for (const query of ["", "?dates=", "?dates=2026-02-30", `?dates=${Array(32).fill("2026-04-01")}`])
      expect((await app("GET", `/api/supplements/doses${query}`)).status, query).toBe(400);
  });

  it("does not change the food totals of the day", async () => {
    const { app, save, take } = await linked();
    const before = (await app("GET", "/api/diary/days/2026-05-01")).body;
    await take("2026-05-01", [await save()]);
    expect((await app("GET", "/api/diary/days/2026-05-01")).body).toEqual(before);
  });

  it("keeps each user's supplements and doses to that user", async () => {
    const alice = await linked();
    const bob = await linked();
    const id = await alice.save();
    const [dose] = (await alice.take("2026-06-01", [id])).body.doses;
    expect((await bob.app("PUT", `/api/supplements/${id}`, calcium)).status).toBe(404);
    expect((await bob.take("2026-06-01", [id])).status).toBe(404);
    await bob.app("DELETE", `/api/supplements/${id}`, {});
    await bob.untake("2026-06-01", [dose.dose_id]);
    expect(await bob.day("2026-06-01")).toMatchObject({ supplements: [], doses: [] });
    expect((await bob.app("GET", "/api/supplements/doses?dates=2026-06-01")).body.doses).toEqual([]);
    expect(await alice.day("2026-06-01")).toMatchObject({
      supplements: [{ supplement_id: id, name: calcium.name }],
      doses: [{ dose_id: dose.dose_id }],
    });
  });

  it("exports supplements and doses", async () => {
    const { userId, save, take } = await linked();
    const id = await save();
    await take("2026-07-01", [id]);
    const data = await collectExport(database.db, userId);
    expect(data.supplements).toMatchObject([{ id, label_count: 2 }]);
    expect(data.supplement_doses).toMatchObject([{ supplement_id: id, local_date: "2026-07-01" }]);
    expect(renderExport(data, "csv")).toContain("Glucosamine sulphate");
  });

  it("reads a supplement label with its own prompt", async () => {
    const { app } = await linked();
    modelRequests = [];
    modelAnswer = { ...calcium, amounts_for: 2 };
    const image = `/9j/${"A".repeat(1_000_000)}`;
    const res = await app("POST", "/api/assistant/supplement-labels", { image });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.label).toMatchObject({
      name: calcium.name,
      form: "tablet",
      label_count: 2,
      nutrients: [{ key: "vitamin_d", amount: 10, nrv_percent: 200 }, { key: "calcium" }, { key: null }],
      not_read: [],
    });
    expect(modelRequests[0].messages[0].content[0].text).toContain("food supplement label");
    modelAnswer = { nutrients: [] };
    expect(
      (await app("POST", "/api/assistant/supplement-labels", { image: "/9j/4AAQSkZJRg==" })).body,
    ).toEqual({
      label: null,
    });
  });
});
