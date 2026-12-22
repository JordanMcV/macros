import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { localDate } from "@macros/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { foods } from "../src/db/schema.ts";
import { appTokenAllowed } from "../src/http/session.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

type Reply = { status?: number; body: unknown };

class FakeModel {
  replies: Reply[] = [];
  requests: any[] = [];
  private server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      this.requests.push(JSON.parse(raw));
      const reply = this.replies.shift() ?? { status: 400, body: { error: "no scripted reply" } };
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });

  async start() {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close() {
    this.server.closeAllConnections();
    return new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const text = (content: string): Reply => ({
  body: { model: "m", choices: [{ message: { content } }], usage: { cost: 0.0001 } },
});
const toolCall = (name: string, args: unknown): Reply => ({
  body: {
    model: "m",
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            {
              id: `call-${randomUUID()}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  },
});

const IMAGE = "/9j/4AAQSkZJRg==";
const printed = {
  basis: "100g",
  kj: 934,
  kcal: 221,
  fat: 2.6,
  saturates: 0.5,
  carbohydrate: 38.4,
  sugars: "3.1g",
  fibre: 5.9,
  protein: 8.2,
  salt: 0.97,
  serving_size: 45,
  serving_label: "1 slice",
  name: null,
  brand: null,
};
const labelReply = (values: Record<string, unknown> = {}) =>
  text(`\`\`\`json\n${JSON.stringify({ ...printed, ...values })}\n\`\`\``);
const twoSlices = {
  name: "Brown soda bread",
  brand: null,
  amount_text: "2 slices",
  serving_count: 2,
  amount: null,
  meal: "lunch",
  date: null,
};

describe("label route access for app tokens", () => {
  it("allows POST only", () => {
    expect(appTokenAllowed("POST", "/api/assistant/labels")).toBe(true);
    expect(appTokenAllowed("GET", "/api/assistant/labels")).toBe(false);
  });
});

describe.skipIf(!testDatabaseKind)(`assistant labels (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let fake: FakeModel;
  let stack: Stack;
  let disabled: Stack;
  let alice: TestBrowser;
  const today = () => localDate(new Date(), "Europe/London");
  const turn = (body: Record<string, unknown>) =>
    alice.json("/api/assistant/turns", { turn_id: randomUUID(), ...body });
  const entries = async (meal: string) =>
    (await alice.json(`/api/diary/days/${today()}`)).body.meals[meal].entries;

  beforeAll(async () => {
    database = await startTestDatabase();
    fake = new FakeModel();
    const ASSISTANT_BASE_URL = await fake.start();
    stack = await startStack(database.db, {
      OPENROUTER_API_KEY: "test-key",
      ASSISTANT_BASE_URL,
      ASSISTANT_WEB: "off",
    });
    disabled = await startStack(database.db, { OPENROUTER_API_KEY: "" });
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await disabled?.close();
    await fake?.close();
    await database?.close();
  });
  // A user a test, so the turn limit of one does not reach the next.
  beforeEach(async () => {
    fake.replies = [];
    fake.requests = [];
    const { authenticator } = await seedUser(database.db, { name: `Label ${randomUUID()}` });
    alice = stack.browser();
    expect((await signIn(alice, authenticator)).status).toBe(200);
  });

  it("reads a label with one request, reasoning off", async () => {
    fake.replies = [labelReply()];
    const res = await alice.json("/api/assistant/labels", { image: IMAGE });
    expect(res.status).toBe(200);
    expect(res.body.label).toMatchObject({
      values_per: "100g",
      serving: { label: "1 slice", size: 45, unit: "g" },
      nutrients: { energy_kcal: 221, sugars_g: 3.1 },
      check: [],
    });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].reasoning).toEqual({ enabled: false });
    expect(fake.requests[0].messages[0].content[1].image_url.url).toBe(`data:image/jpeg;base64,${IMAGE}`);
  });

  it("answers null without a table, retries once, and then gives up", async () => {
    fake.replies = [text(JSON.stringify({ basis: "100g", kcal: null }))];
    expect((await alice.json("/api/assistant/labels", { image: IMAGE })).body).toEqual({ label: null });

    fake.replies = [text(""), labelReply()];
    expect((await alice.json("/api/assistant/labels", { image: IMAGE })).body.label).not.toBeNull();

    fake.requests = [];
    fake.replies = [
      { status: 500, body: {} },
      { status: 500, body: {} },
    ];
    expect((await alice.json("/api/assistant/labels", { image: IMAGE })).status).toBe(502);
    expect(fake.requests).toHaveLength(2);
  });

  it("takes a photo above the usual body limit, and refuses other bodies and images", async () => {
    fake.replies = [labelReply()];
    const large = `/9j/${"A".repeat(1_000_000)}`;
    expect((await alice.json("/api/assistant/labels", { image: large })).status).toBe(200);
    expect((await alice.json("/api/assistant/labels", { image: "A".repeat(4_000_000) })).status).toBe(413);
    expect((await alice.json("/api/foods", { name: "A".repeat(1_000_000) })).status).toBe(413);
    expect((await alice.json("/api/assistant/labels", { image: "iVBORw0KGgo=" })).status).toBe(400);
    expect((await turn({ message: " " })).status).toBe(400);
  });

  it("logs a label food to the day the user named", async () => {
    fake.replies = [
      labelReply(),
      toolCall("propose_label_food", { ...twoSlices, date: "2026-12-24" }),
      text("Here is the food."),
    ];
    const [proposal] = (await turn({ message: "Two slices for lunch on Thursday", image: IMAGE })).body
      .proposals;
    expect(proposal).toMatchObject({ meal: "lunch", date: "2026-12-24" });
    const res = await alice.json(`/api/assistant/proposals/${proposal.id}/confirm`, { meal: "lunch" });
    expect(res.body.write.output.date).toBe("2026-12-24");
  });

  it("proposes the amount from the label's values, then saves the food and logs its servings", async () => {
    fake.replies = [labelReply(), toolCall("propose_label_food", twoSlices), text("Here is the food.")];
    const res = await turn({ message: "Two slices of this brown soda bread for lunch", image: IMAGE });
    expect(res.status).toBe(200);
    expect(res.body.writes).toEqual([]);
    expect(res.body.label.nutrients.energy_kcal).toBe(221);
    const [proposal] = res.body.proposals;
    expect(proposal).toMatchObject({
      name: "Brown soda bread",
      serving_name: "2 slices",
      serving_grams: 90,
      kcal: 198.9,
      protein_g: 7.38,
      carbs_g: 34.56,
      fat_g: 2.34,
      source_url: null,
      source_kind: "label",
      meal: "lunch",
      label: { amount: 90, unit: "g", serving_count: 2 },
    });
    // The turn's model gets the values as text, and never the photo.
    expect(JSON.stringify(fake.requests[1].messages)).not.toContain("image_url");
    expect(fake.requests[1].messages.at(-1).content).toContain('"energy_kcal":221');
    expect(fake.requests[1].messages[0].content).toContain("Food from a label photo");

    const confirmPath = `/api/assistant/proposals/${proposal.id}/confirm`;
    const first = await alice.json(confirmPath, { meal: "lunch" });
    expect(first.status).toBe(200);
    const [food] = await database.db.select().from(foods).where(eq(foods.id, first.body.food_id));
    expect(food).toMatchObject({ name: "Brown soda bread", energyKcal: 221, saltG: 0.97, sourceUrl: null });
    const lunch = await entries("lunch");
    expect(lunch).toHaveLength(1);
    expect(lunch[0]).toMatchObject({ serving_label: "1 slice", quantity: { count: 2 } });
    expect(lunch[0].nutrients.energy_kcal).toBeCloseTo(198.9, 0);

    expect((await alice.json(confirmPath, { meal: "lunch" })).body).toEqual(first.body);
    expect(await entries("lunch")).toHaveLength(1);
  });

  it("saves the values the user corrected", async () => {
    fake.replies = [
      labelReply({ fat: null }),
      toolCall("propose_label_food", { ...twoSlices, serving_count: null, amount: 60, amount_text: "60 g" }),
      text("Check the fat."),
    ];
    const res = await turn({ message: "60 g of this", image: IMAGE });
    const [proposal] = res.body.proposals;
    expect(proposal).toMatchObject({ fat_g: null, label: { reading: { not_read: ["fat_g"] } } });
    expect(JSON.parse(fake.requests[2].messages.at(-1).content).summary).toContain("fat_g");

    const confirmed = await alice.json(`/api/assistant/proposals/${proposal.id}/confirm`, {
      meal: "dinner",
      food: {
        idempotency_key: "from-the-app",
        name: "Soda bread",
        values_per: "100g",
        nutrients: { energy_kcal: 221, fat_g: 2.6 },
      },
    });
    expect(confirmed.status).toBe(200);
    const [food] = await database.db.select().from(foods).where(eq(foods.id, confirmed.body.food_id));
    expect(food).toMatchObject({ name: "Soda bread", fatG: 2.6 });
    const dinner = await entries("dinner");
    expect(dinner[0]).toMatchObject({ quantity: { grams: 60 } });
  });

  it("logs a drink in millilitres", async () => {
    fake.replies = [
      labelReply({ basis: "100ml", serving_size: 250, serving_label: "1 glass" }),
      toolCall("propose_label_food", {
        ...twoSlices,
        amount_text: "330 ml",
        serving_count: null,
        amount: 330,
      }),
      text("Here."),
    ];
    const [proposal] = (await turn({ message: "330 ml of this", image: IMAGE })).body.proposals;
    expect(proposal).toMatchObject({ serving_grams: null, label: { amount: 330, unit: "ml" } });
    const res = await alice.json(`/api/assistant/proposals/${proposal.id}/confirm`, { meal: "snacks" });
    expect(res.status).toBe(200);
    expect((await entries("snacks"))[0]).toMatchObject({ quantity: { millilitres: 330 } });
  });

  it("asks for the weight when the label has no serving size", async () => {
    fake.replies = [
      labelReply({ serving_size: null }),
      toolCall("propose_label_food", twoSlices),
      text("How many grams?"),
    ];
    const res = await turn({ message: "Two slices", image: IMAGE });
    expect(res.body.proposals).toEqual([]);
    expect(JSON.parse(fake.requests[2].messages.at(-1).content).error).toBe("no_serving_size");
    expect(res.body.reply).toBe("How many grams?");

    // The answer comes without the photo; the app sends the reading back with the first message.
    fake.replies = [
      toolCall("propose_label_food", { ...twoSlices, serving_count: null, amount: 80 }),
      text("Here."),
    ];
    const next = await turn({
      message: "80 g",
      history: [
        { role: "user", content: "Two slices", label: res.body.label },
        { role: "assistant", content: "How many grams?" },
      ],
    });
    expect(next.body.proposals[0]).toMatchObject({ kcal: 176.8 });
    expect(next.body.label).toBeNull();
  });

  it("answers without the model's turn when the photo has no label", async () => {
    fake.replies = [text(JSON.stringify({ kcal: null }))];
    const res = await turn({ message: "", image: IMAGE });
    expect(res.body.reply).toContain("could not read a nutrition table");
    expect(res.body).toMatchObject({ label: null, proposals: [], incomplete: false });
    expect(fake.requests).toHaveLength(1);
  });

  it("offers the label tool only with a label", async () => {
    fake.replies = [text("Hello.")];
    await turn({ message: "hi" });
    expect(fake.requests[0].tools.map((t: any) => t.function.name)).not.toContain("propose_label_food");
  });

  it("answers 502 when the photo cannot be sent to the model, and 503 without a key", async () => {
    fake.replies = [{ status: 400, body: {} }];
    expect((await turn({ message: "this", image: IMAGE })).status).toBe(502);

    const { authenticator } = await seedUser(database.db, { name: "No key" });
    const browser = disabled.browser();
    await signIn(browser, authenticator);
    expect((await browser.json("/api/assistant/labels", { image: IMAGE })).status).toBe(503);
  });
});
