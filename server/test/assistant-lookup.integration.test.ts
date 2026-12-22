import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { addDays, localDate } from "@macros/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runAssistantTurn } from "../src/assistant/turn.ts";
import type { FetchedPage, WebDeps } from "../src/assistant/web.ts";
import { assistantProposals, foods } from "../src/db/schema.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { seedFoods } from "./diary-fixtures.ts";
import { seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

type Reply = { body: unknown };

class FakeModel {
  replies: Reply[] = [];
  requests: { body: any }[] = [];
  private server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      this.requests.push({ body: JSON.parse(raw) });
      const reply = this.replies.shift() ?? { body: { error: "no scripted reply" } };
      res.writeHead(200, { "content-type": "application/json" });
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

const text = (content: string, cost = 0.0001): Reply => ({
  body: { model: "m", choices: [{ message: { content } }], usage: { cost } },
});
const toolCall = (name: string, args: unknown, cost = 0.0001): Reply => ({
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
    usage: { cost },
  },
});
const toolResults = (fake: FakeModel) =>
  (fake.requests.at(-1)?.body.messages ?? [])
    .filter((m: { role: string }) => m.role === "tool")
    .map((m: { content: string }) => JSON.parse(m.content));

const PDF_URL = "https://www.odeon.co.uk/media/nutrition.pdf";
const PAGE = "Medium Sweet 191g  3672.13  876.74  35.45  2.79  117.29  34.14  16.78  13.66";

const popcorn = {
  name: "Sweet popcorn",
  brand: "ODEON",
  serving_name: "Medium",
  serving_grams: 191,
  kcal: 876.74,
  protein_g: 13.66,
  carbs_g: 117.29,
  fat_g: 35.45,
  source_url: PDF_URL,
  source_kind: "official",
  meal: null,
  date: null,
};

describe.skipIf(!testDatabaseKind)(`assistant web lookup (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let fake: FakeModel;
  let baseUrl: string;
  let food: Awaited<ReturnType<typeof seedFoods>>;
  let pages: Record<string, FetchedPage>;
  let searches: string[];
  const web: WebDeps = {
    fetchPage: async (url) => pages[url] ?? { status: 404, url, text: "" },
    search: async (query) => {
      searches.push(query);
      return { results: [{ title: "ODEON nutrition", url: PDF_URL, snippet: "" }], cost: 0.001 };
    },
  };
  const budget = { turnUsd: 0.05, remainingUsd: 0.5 };
  let userId: string;

  const lookupTurn = (
    message: string,
    options: { budget?: typeof budget; now?: Date; timeZone?: string } = {},
  ) =>
    runAssistantTurn({
      db: database.db,
      endpoint: { baseUrl, model: "m" },
      caller: {
        scope: { userId, client: "web", clientLabel: "web", grantId: null },
        timeZone: options.timeZone ?? "Europe/London",
      },
      turnId: randomUUID(),
      history: [],
      message,
      now: options.now ?? new Date(),
      web: { deps: web, budget: options.budget ?? budget },
    });

  beforeAll(async () => {
    database = await startTestDatabase();
    food = await seedFoods(database.db);
    fake = new FakeModel();
    baseUrl = await fake.start();
    userId = (await seedUser(database.db, { name: "Lookup" })).userId;
  }, 120_000);
  afterAll(async () => {
    await fake?.close();
    await database?.close();
  });
  beforeEach(() => {
    fake.replies = [];
    fake.requests = [];
    searches = [];
    pages = { [PDF_URL]: { status: 200, url: PDF_URL, text: PAGE } };
  });

  it("searches, reads the source, and returns a stored proposal without writing", async () => {
    fake.replies = [
      toolCall("web_search", { query: "odeon nutrition pdf" }),
      toolCall("fetch_url", { url: PDF_URL }),
      toolCall("propose_food", popcorn),
      text("Here is the medium sweet popcorn from ODEON."),
    ];
    const result = await lookupTurn("Log the Odeon medium sweet popcorn");
    expect(result.writes).toEqual([]);
    expect(result.usedWeb).toBe(true);
    expect(result.proposals).toHaveLength(1);
    const [proposal] = result.proposals;
    expect(proposal).toMatchObject({ ...popcorn, id: expect.any(String) });
    const [row] = await database.db
      .select()
      .from(assistantProposals)
      .where(eq(assistantProposals.id, proposal?.id as string));
    expect(row?.userId).toBe(userId);
    expect(row?.proposal).toEqual(popcorn);
    expect(fake.requests[0]?.body.tools.map((t: any) => t.function.name)).toContain("fetch_url");
    expect(fake.requests[0]?.body.messages[0].content).toContain("Looking up food eaten out");
  });

  it.each([
    ["2026-12-23", "2026-12-23"],
    ["today", "2026-12-23"],
    ["yesterday", "2026-12-22"],
  ])("keeps the meal, and the day %s as the user's local date", async (date, expected) => {
    fake.replies = [
      toolCall("fetch_url", { url: PDF_URL }),
      toolCall("propose_food", { ...popcorn, meal: "lunch", date }),
      text("Here it is."),
    ];
    // 00:30 on 23 December in Kathmandu, still 22 December in UTC.
    const result = await lookupTurn("Odeon popcorn for lunch", {
      now: new Date("2026-12-22T18:45:00Z"),
      timeZone: "Asia/Kathmandu",
    });
    expect(result.proposals).toMatchObject([{ meal: "lunch", date: expected }]);
    expect(fake.requests[0]?.body.messages[0].content).toContain("For tomorrow, send 2026-12-24");
  });

  it("refuses a proposal whose source was not fetched in the turn", async () => {
    fake.replies = [toolCall("propose_food", popcorn), text("Sorry.")];
    const result = await lookupTurn("Odeon popcorn");
    expect(result.proposals).toEqual([]);
    expect(toolResults(fake)[0]).toMatchObject({ error: "source_not_fetched" });
  });

  it("blocks diary writes for the rest of a turn that read a web page", async () => {
    fake.replies = [
      toolCall("fetch_url", { url: PDF_URL }),
      toolCall("quick_add", { date: "today", meal: "snacks", label: "Injected", energy_kcal: 5000 }),
      text("Done."),
    ];
    const result = await lookupTurn("Read this page");
    expect(result.writes).toEqual([]);
    expect(toolResults(fake)[1]).toMatchObject({ error: "writes_blocked_after_web" });
  });

  it("blocks diary writes for the rest of a turn that only searched the web", async () => {
    fake.replies = [
      toolCall("web_search", { query: "odeon popcorn nutrition" }),
      toolCall("quick_add", { date: "today", meal: "snacks", label: "Injected", energy_kcal: 5000 }),
      text("Done."),
    ];
    const result = await lookupTurn("Search for this");
    expect(result.writes).toEqual([]);
    expect(toolResults(fake)[1]).toMatchObject({ error: "writes_blocked_after_web" });
  });

  it("still allows diary writes in a turn that did not touch the web", async () => {
    fake.replies = [
      toolCall("log_foods", {
        date: "today",
        meal: "breakfast",
        items: [{ food_id: food.bread, serving_id: food.slice, count: 1 }],
      }),
      text("Logged."),
    ];
    const result = await lookupTurn("A slice of toast");
    expect(result.writes).toHaveLength(1);
    expect(result.usedWeb).toBe(false);
  });

  it("allows two searches and four fetches, then tells the model to stop", async () => {
    fake.replies = [
      toolCall("web_search", { query: "one" }),
      toolCall("web_search", { query: "two" }),
      toolCall("web_search", { query: "three" }),
      ...[1, 2, 3, 4, 5].map((page) => toolCall("fetch_url", { url: PDF_URL, page })),
      text("I could not find it."),
    ];
    await lookupTurn("Odeon popcorn");
    const results = toolResults(fake);
    expect(searches).toEqual(["one", "two"]);
    expect(results[2]).toMatchObject({ error: "search_limit" });
    expect(results.slice(3, 7).every((r: any) => !r.error)).toBe(true);
    expect(results[7]).toMatchObject({ error: "fetch_limit" });
  });

  it("tells the model a site that answers 403 is blocked", async () => {
    pages[PDF_URL] = { status: 403, url: PDF_URL, text: "" };
    fake.replies = [
      toolCall("fetch_url", { url: PDF_URL }),
      text("I couldn't read Odeon's nutrition information."),
    ];
    await lookupTurn("Odeon popcorn");
    expect(toolResults(fake)[0]).toMatchObject({ error: "blocked" });
  });

  it("stops looking once the turn reaches its budget or the day's allowance is used", async () => {
    fake.replies = [
      toolCall("web_search", { query: "one" }, 0.06),
      toolCall("fetch_url", { url: PDF_URL }),
      text("Stopped."),
    ];
    await lookupTurn("Odeon popcorn");
    expect(toolResults(fake)[1]).toMatchObject({ error: "lookup_budget" });

    fake.requests = [];
    fake.replies = [toolCall("web_search", { query: "one" }), text("Stopped.")];
    await lookupTurn("Odeon popcorn", { budget: { turnUsd: 0.05, remainingUsd: 0 } });
    expect(toolResults(fake)[0]).toMatchObject({ error: "daily_lookup_limit" });
    expect(searches).toEqual(["one"]);
  });
});

describe.skipIf(!testDatabaseKind)(`assistant proposal confirm (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let stack: Stack;
  let alice: TestBrowser & { userId: string };
  let bob: TestBrowser & { userId: string };
  const today = () => localDate(new Date(), "Europe/London");

  async function signedIn(name: string) {
    const { userId, authenticator } = await seedUser(database.db, { name });
    const browser = stack.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return Object.assign(browser, { userId });
  }
  async function propose(owner: string, values: Record<string, unknown> = {}) {
    const [row] = await database.db
      .insert(assistantProposals)
      .values({ userId: owner, proposal: { ...popcorn, ...values } as never })
      .returning({ id: assistantProposals.id });
    return row?.id as string;
  }
  const confirm = (browser: TestBrowser, id: string, body: unknown = { meal: "snacks" }) =>
    browser.json(`/api/assistant/proposals/${id}/confirm`, body);

  beforeAll(async () => {
    database = await startTestDatabase();
    stack = await startStack(database.db, { OPENROUTER_API_KEY: "test-key", ASSISTANT_WEB: "off" });
    alice = await signedIn("Alice");
    bob = await signedIn("Bob");
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await database?.close();
  });

  it("creates the food with its source URL, logs one serving, and repeats safely", async () => {
    const id = await propose(alice.userId);
    const first = await confirm(alice, id);
    expect(first.status).toBe(200);
    expect(first.body.write.tool).toBe("log_foods");
    expect(first.body.write.output.date).toBe(today());
    const [created] = await database.db.select().from(foods).where(eq(foods.id, first.body.food_id));
    expect(created).toMatchObject({ name: "Sweet popcorn", brand: "ODEON", sourceUrl: PDF_URL });

    const day = await alice.json(`/api/diary/days/${today()}`);
    const snacks = day.body.meals.snacks.entries;
    expect(snacks).toHaveLength(1);
    expect(snacks[0].nutrients.energy_kcal).toBeCloseTo(876.74, 0);

    const again = await confirm(alice, id);
    expect(again.body).toEqual(first.body);
    const after = await alice.json(`/api/diary/days/${today()}`);
    expect(after.body.meals.snacks.entries).toHaveLength(1);
  });

  it("leaves out macros the source did not give", async () => {
    const id = await propose(alice.userId, {
      protein_g: null,
      carbs_g: null,
      fat_g: null,
      kcal: 674.9,
      serving_grams: 146,
    });
    const res = await confirm(alice, id, { meal: "dinner" });
    const [created] = await database.db.select().from(foods).where(eq(foods.id, res.body.food_id));
    expect(created?.proteinG).toBeNull();
    expect(created?.fatG).toBeNull();
  });

  it("quick adds when the source gave no serving weight", async () => {
    const id = await propose(alice.userId, { serving_grams: null });
    const res = await confirm(alice, id, { meal: "lunch" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ food_id: null, write: { tool: "quick_add" } });
  });

  it("logs to the day of the proposal when the app sends none, and to the app's day when it does", async () => {
    const tomorrow = addDays(today(), 1);
    const named = await confirm(alice, await propose(alice.userId, { date: tomorrow }), { meal: "lunch" });
    expect(named.body.write.output).toMatchObject({ date: tomorrow, items: [{ meal: "lunch" }] });
    const changed = await confirm(
      alice,
      await propose(alice.userId, { date: tomorrow, serving_grams: null }),
      {
        meal: "lunch",
        date: addDays(today(), 2),
      },
    );
    expect(changed.body.write.output.date).toBe(addDays(today(), 2));
  });

  it("answers 404 for another user's proposal or an unknown id", async () => {
    const id = await propose(alice.userId);
    expect((await confirm(bob, id)).status).toBe(404);
    expect((await confirm(bob, randomUUID())).status).toBe(404);
    expect((await confirm(bob, "not-a-uuid")).status).toBe(404);
  });

  it("refuses a confirm without a valid meal", async () => {
    const id = await propose(alice.userId);
    expect((await confirm(alice, id, { meal: "elevenses" })).status).toBe(400);
  });
});
