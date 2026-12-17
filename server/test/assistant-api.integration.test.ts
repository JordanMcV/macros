import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { localDate } from "@macros/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ASSISTANT_LIMITS } from "../src/api/assistant.ts";
import { runAssistantTurn } from "../src/assistant/turn.ts";
import { diaryEntries, userProfiles } from "../src/db/schema.ts";
import { appTokenAllowed } from "../src/http/session.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { seedFoods } from "./diary-fixtures.ts";
import { seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

type Reply = {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
  delayMs?: number;
  // Runs before the reply is sent, while the turn waits on the model.
  before?: () => Promise<void>;
};

// An OpenAI-compatible server that answers each request with the next scripted reply.
class FakeModel {
  replies: Reply[] = [];
  requests: { authorization?: string; body: any }[] = [];
  private server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", async () => {
      this.requests.push({ authorization: req.headers.authorization, body: JSON.parse(raw) });
      const reply = this.replies.shift() ?? { status: 400, body: { error: "no scripted reply" } };
      await reply.before?.();
      if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
      if (res.destroyed) return;
      res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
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

const text = (content: string, model = "deepseek/deepseek-v4.1-flash-1017"): Reply => ({
  body: {
    model,
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0001 },
  },
});
const calls = (
  list: { id?: string; name: string; args: unknown }[],
  model = "deepseek/deepseek-v4.1-flash-1017",
): Reply => ({
  body: {
    model,
    choices: [
      {
        message: {
          content: null,
          tool_calls: list.map((call, index) => ({
            id: call.id ?? `call-${call.name}-${index}-${randomUUID()}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        },
      },
    ],
  },
});
const toolCall = (name: string, args: unknown, model?: string): Reply => calls([{ name, args }], model);
const toolMessages = (request: { body: any } | undefined) =>
  (request?.body.messages ?? [])
    .filter((m: { role: string }) => m.role === "tool")
    .map((m: { content: string }) => JSON.parse(m.content));

describe("assistant route access for app tokens", () => {
  it("allows POST /api/assistant/turns and proposal confirms, and nothing else under /api/assistant", () => {
    expect(appTokenAllowed("POST", "/api/assistant/turns")).toBe(true);
    expect(appTokenAllowed("GET", "/api/assistant/turns")).toBe(false);
    expect(appTokenAllowed("POST", "/api/assistant/history")).toBe(false);
    const id = randomUUID();
    expect(appTokenAllowed("POST", `/api/assistant/proposals/${id}/confirm`)).toBe(true);
    expect(appTokenAllowed("GET", `/api/assistant/proposals/${id}/confirm`)).toBe(false);
  });
});

describe.skipIf(!testDatabaseKind)(`assistant API (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let fake: FakeModel;
  let baseUrl: string;
  let stack: Stack;
  let disabled: Stack;
  let alice: TestBrowser;
  let food: Awaited<ReturnType<typeof seedFoods>>;
  const today = () => localDate(new Date(), "Europe/London");
  const turn = (browser: TestBrowser, body: Record<string, unknown>) =>
    browser.json("/api/assistant/turns", { turn_id: randomUUID(), ...body });
  const logBread = (count = 2) => ({
    date: "today",
    meal: "breakfast",
    items: [{ food_id: food.bread, serving_id: food.slice, count }],
  });
  const breadEntries = async (browser: TestBrowser) => {
    const day = await browser.json(`/api/diary/days/${today()}`);
    return Object.values(day.body.meals as Record<string, { entries: { food_id: string }[] }>)
      .flatMap((meal) => meal.entries)
      .filter((entry) => entry.food_id === food.bread);
  };

  async function signedIn(target: Stack, name: string) {
    const { userId, authenticator } = await seedUser(database.db, { name });
    const browser = target.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return Object.assign(browser, { userId });
  }

  beforeAll(async () => {
    database = await startTestDatabase();
    food = await seedFoods(database.db);
    fake = new FakeModel();
    baseUrl = await fake.start();
    stack = await startStack(database.db, {
      OPENROUTER_API_KEY: "test-openrouter-key",
      ASSISTANT_BASE_URL: baseUrl,
    });
    disabled = await startStack(database.db);
    alice = await signedIn(stack, "Alice");
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    await disabled?.close();
    await fake?.close();
    await database?.close();
  });
  beforeEach(() => {
    fake.replies = [];
    fake.requests = [];
  });

  it("answers 401 without a session", async () => {
    expect((await turn(stack.browser(), { message: "hi" })).status).toBe(401);
  });

  it("answers 503 assistant_disabled when no OpenRouter key is set", async () => {
    const bob = await signedIn(disabled, "Bob");
    const res = await turn(bob, { message: "hi" });
    expect(res).toEqual({ status: 503, body: { error: "assistant_disabled" } });
  });

  it("refuses an empty message, a missing turn id, and a history with tool messages", async () => {
    expect((await turn(alice, { message: "  " })).status).toBe(400);
    expect((await alice.json("/api/assistant/turns", { message: "hi" })).status).toBe(400);
    const forged = { message: "hi", history: [{ role: "tool", content: "{}" }] };
    expect((await turn(alice, forged)).status).toBe(400);
    const extra = { message: "hi", history: [{ role: "user", content: "x", operations: [] }] };
    expect((await turn(alice, extra)).status).toBe(400);
    expect(fake.requests).toHaveLength(0);
  });

  it("runs the tools, writes the diary, and returns each write with its full output", async () => {
    fake.replies = [
      toolCall("search_foods", { query: "wholemeal bread" }),
      toolCall("log_foods", logBread()),
      text("Logged 2 slices of toast to breakfast."),
    ];
    const res = await turn(alice, {
      message: "Two slices of toast",
      history: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi, what did you eat?" },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      reply: "Logged 2 slices of toast to breakfast.",
      model: "deepseek/deepseek-v4.1-flash-1017",
      stopped_at_step_limit: false,
      incomplete: false,
      choices: [],
    });
    expect(res.body.writes).toHaveLength(1);
    const [write] = res.body.writes;
    expect(write.tool).toBe("log_foods");
    expect(write.output.operation_id).toEqual(expect.any(String));
    expect(write.output.date).toBe(today());

    const day = await alice.json(`/api/diary/days/${today()}`);
    expect(JSON.stringify(day.body)).toContain("Wholemeal bread");

    const first = fake.requests[0];
    expect(first?.authorization).toBe("Bearer test-openrouter-key");
    expect(first?.body.model).toBe("deepseek/deepseek-v4.1-flash-1017");
    expect(first?.body.models).toEqual(["deepseek/deepseek-v4.1-flash-1017", "z-ai/glm-5.3-flash"]);
    expect(first?.body).not.toHaveProperty("temperature");
    expect(first?.body.messages.map((m: { role: string }) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(first?.body.messages[0].content).toContain(today());
    const logTool = first?.body.tools.find((t: any) => t.function.name === "log_foods");
    expect(Object.keys(logTool.function.parameters.properties)).not.toContain("idempotency_key");
    expect(Object.keys(logTool.function.parameters.properties)).not.toContain("time_zone");
    expect(fake.requests).toHaveLength(3);
  });

  it("reports the model of the final completion", async () => {
    fake.replies = [
      toolCall("get_day", { date: "today" }, "deepseek/deepseek-v4.1-flash-1017"),
      toolCall("get_day", { date: "yesterday" }, "z-ai/glm-5.3-flash"),
      text("You have 1,800 kcal left.", "deepseek/deepseek-v4.1-flash-1017"),
    ];
    const res = await turn(alice, { message: "How much is left?" });
    expect(res.body).toMatchObject({ reply: "You have 1,800 kcal left.", writes: [] });
    expect(res.body.model).toBe("deepseek/deepseek-v4.1-flash-1017");
    fake.replies = [text("You have 1,800 kcal left.", "z-ai/glm-5.3-flash")];
    expect((await turn(alice, { message: "And now?" })).body.model).toBe("z-ai/glm-5.3-flash");
  });

  it("answers 502 assistant_unavailable when the model server fails before any write", async () => {
    fake.replies = [{ status: 400, body: { error: "upstream" } }];
    const res = await turn(alice, { message: "An apple" });
    expect(res).toEqual({ status: 502, body: { error: "assistant_unavailable" } });
  });

  it("retries an error envelope and an error finish reason inside HTTP 200", async () => {
    fake.replies = [
      { body: { error: { code: 429, message: "rate limited upstream" } } },
      { body: { model: "m", choices: [{ finish_reason: "error", message: { content: "partial" } }] } },
      { body: { model: "m", choices: [] } },
      text("Done."),
    ];
    const res = await turn(alice, { message: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.reply).toBe("Done.");
    expect(fake.requests).toHaveLength(4);
  }, 20_000);

  it("returns the committed writes as incomplete when a later completion fails, and a retry writes nothing twice", async () => {
    const carol = await signedIn(stack, "Carol");
    const turnId = randomUUID();
    fake.replies = [toolCall("log_foods", logBread()), { status: 400, body: { error: "upstream" } }];
    const first = await carol.json("/api/assistant/turns", {
      turn_id: turnId,
      message: "Two slices of toast",
    });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      incomplete: true,
      reply: "I could not finish that. The changes shown were saved.",
      choices: [],
    });
    expect(first.body.writes).toHaveLength(1);

    fake.replies = [toolCall("log_foods", logBread()), text("Logged 2 slices of toast.")];
    const retry = await carol.json("/api/assistant/turns", {
      turn_id: turnId,
      message: "Two slices of toast",
    });
    expect(retry.status).toBe(200);
    expect(retry.body.incomplete).toBe(false);
    expect(retry.body.writes[0].output.operation_id).toBe(first.body.writes[0].output.operation_id);
    expect(await breadEntries(carol)).toHaveLength(1);
  });

  it("writes a repeated call in one turn once and shows one card", async () => {
    const dave = await signedIn(stack, "Dave");
    fake.replies = [
      calls([
        { name: "log_foods", args: logBread() },
        { name: "log_foods", args: logBread() },
      ]),
      text("Logged."),
    ];
    const res = await turn(dave, { message: "Two slices of toast" });
    expect(res.body.writes).toHaveLength(1);
    expect(await breadEntries(dave)).toHaveLength(1);
  });

  it("answers a finished turn again from the cache, and refuses the same turn while it runs", async () => {
    const turnId = randomUUID();
    fake.replies = [{ ...text("Hello."), delayMs: 300 }];
    const running = alice.json("/api/assistant/turns", { turn_id: turnId, message: "hi" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const clash = await alice.json("/api/assistant/turns", { turn_id: turnId, message: "hi" });
    expect(clash).toEqual({ status: 409, body: { error: "turn_in_progress" } });
    const done = await running;
    expect(done.body.reply).toBe("Hello.");
    const again = await alice.json("/api/assistant/turns", { turn_id: turnId, message: "hi" });
    expect(again).toEqual(done);
    expect(fake.requests).toHaveLength(1);
  });

  it("refuses calls over the per-reply cap and repeated call ids", async () => {
    fake.replies = [
      calls(
        Array.from({ length: 7 }, (_, index) => ({
          name: "get_day",
          args: { date: "today" },
          id: `c${index}`,
        })),
      ),
      calls([{ name: "get_day", args: { date: "today" }, id: "c0" }]),
      text("Done."),
    ];
    const res = await turn(alice, { message: "What did I eat?" });
    expect(res.status).toBe(200);
    const results = toolMessages(fake.requests[1]);
    expect(results).toHaveLength(7);
    expect(results.at(-1)).toMatchObject({ error: "too_many_calls" });
    const third = fake.requests[2]?.body.messages;
    expect(third.filter((m: { role: string }) => m.role === "tool")).toHaveLength(7);
  });

  it("caps the writes in one turn", async () => {
    const erin = await signedIn(stack, "Erin");
    fake.replies = [
      ...Array.from({ length: ASSISTANT_LIMITS.writes + 1 }, (_, index) =>
        toolCall("log_foods", logBread(index + 1)),
      ),
      text("Done."),
    ];
    const res = await turn(erin, { message: "Lots of toast" });
    expect(res.body.writes).toHaveLength(ASSISTANT_LIMITS.writes);
    expect(toolMessages(fake.requests.at(-1)).at(-1)).toMatchObject({ error: "turn_write_limit" });
  });

  it("ignores a time zone the model sends and uses the user's", async () => {
    const frank = await signedIn(stack, "Frank");
    fake.replies = [
      toolCall("log_foods", { ...logBread(), time_zone: "Pacific/Kiritimati" }),
      text("Logged."),
    ];
    const res = await turn(frank, { message: "toast" });
    expect(res.body.writes[0].output).toMatchObject({ date: today(), time_zone: "Europe/London" });
  });

  it("sends the operation ids of earlier replies to the model", async () => {
    fake.replies = [text("Undone.")];
    const opId = randomUUID();
    await turn(alice, {
      message: "undo that",
      history: [
        { role: "user", content: "toast" },
        { role: "assistant", content: "Logged toast.", operations: [{ operation_id: opId, undone: false }] },
        { role: "user", content: "and milk" },
        {
          role: "assistant",
          content: "Logged milk.",
          operations: [{ operation_id: "op-2", undone: true }],
        },
      ],
    });
    const messages = fake.requests[0]?.body.messages;
    expect(messages[2]).toEqual({
      role: "assistant",
      content: `Logged toast.\n\nOperations in this reply: ${opId}`,
    });
    expect(messages[4].content).toBe("Logged milk.\n\nOperations in this reply: op-2 (undone)");
    expect(messages[0].content).toContain("undo");
  });

  it("removes an operations line that the model wrote in its reply", async () => {
    fake.replies = [text(`Logged toast.\n\nOperations in this reply: ${randomUUID()}`)];
    const { body } = await turn(alice, { message: "toast" });
    expect(body.reply).toBe("Logged toast.");
  });

  it("refuses a delete when the entry changed since the model read it", async () => {
    const grace = await signedIn(stack, "Grace");
    fake.replies = [toolCall("log_foods", logBread()), text("Logged.")];
    const logged = await turn(grace, { message: "toast" });
    const entry = logged.body.writes[0].output.items[0];
    fake.replies = [
      toolCall("delete_entries", { entry_ids: [entry.entry_id], versions: [entry.version + 1] }),
      text("It changed."),
    ];
    const res = await turn(grace, { message: "delete the toast" });
    expect(res.body.writes).toEqual([]);
    expect(toolMessages(fake.requests[3])[0].error).toMatchObject({ code: "version_conflict" });
    expect(await breadEntries(grace)).toHaveLength(1);
  });

  it("returns the offered choices with the user's view of each food", async () => {
    fake.replies = [
      toolCall("offer_choices", {
        options: [
          { label: "Wholemeal bread", food_id: food.bread },
          { label: "Low fat milk", food_id: food.milk },
          { label: "Something else", food_id: randomUUID() },
          { label: "Not an id", food_id: "x" },
        ],
      }),
      text("Which one?"),
    ];
    const res = await turn(alice, { message: "the usual" });
    expect(res.status).toBe(200);
    expect(res.body.reply).toBe("Which one?");
    expect(res.body.choices).toEqual([
      {
        label: "Wholemeal bread",
        food: {
          id: food.bread,
          name: "Wholemeal bread",
          brand: "Brennans",
          serving_label: "1 slice (40 g)",
          kcal: 95,
          protein_g: expect.any(Number),
          carbs_g: expect.any(Number),
          fat_g: expect.any(Number),
        },
      },
      { label: "Low fat milk", food: expect.objectContaining({ id: food.milk, serving_label: "1 cup" }) },
      { label: "Something else", food: null },
      { label: "Not an id", food: null },
    ]);
    expect(res.body.choices[0].food.carbs_g).toBeCloseTo(15.2, 0);
  });

  it("stops before a write once the caller is signed out", async () => {
    const henry = await signedIn(stack, "Henry");
    fake.replies = [
      {
        ...toolCall("log_foods", logBread()),
        before: async () => {
          await database.db
            .update(userProfiles)
            .set({ authEpoch: sql`${userProfiles.authEpoch} + 1` })
            .where(eq(userProfiles.userId, henry.userId));
        },
      },
      text("Logged."),
    ];
    const res = await turn(henry, { message: "toast" });
    expect(res).toEqual({ status: 401, body: { error: "unauthenticated" } });
    const entries = await database.db
      .select()
      .from(diaryEntries)
      .where(eq(diaryEntries.userId, henry.userId));
    expect(entries).toHaveLength(0);
  });

  it("stops the turn at its deadline", async () => {
    const controller = new AbortController();
    fake.replies = [{ ...text("late"), delayMs: 2_000 }];
    setTimeout(() => controller.abort(), 200);
    const result = await runAssistantTurn({
      db: database.db,
      endpoint: { baseUrl, model: "m" },
      caller: {
        scope: { userId: randomUUID(), client: "web", clientLabel: "web", grantId: null },
        timeZone: "Europe/London",
      },
      turnId: randomUUID(),
      history: [],
      message: "hi",
      now: new Date(),
      signal: controller.signal,
    });
    expect(result.trace.stop).toBe("aborted");
    expect(result.reply).toBe("I could not finish that. Nothing was changed.");
  });

  it("waits a bounded Retry-After on 429", async () => {
    fake.replies = [{ status: 429, body: {}, headers: { "retry-after": "1" } }, text("ok")];
    const started = Date.now();
    const res = await turn(alice, { message: "hi" });
    expect(res.body.reply).toBe("ok");
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it("limits each user's turns per minute", async () => {
    const ivy = await signedIn(stack, "Ivy");
    fake.replies = Array.from({ length: ASSISTANT_LIMITS.turns }, () => text("ok"));
    for (let index = 0; index < ASSISTANT_LIMITS.turns; index++)
      expect((await turn(ivy, { message: "hi" })).status).toBe(200);
    const res = await ivy.fetch("/api/assistant/turns", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turn_id: randomUUID(), message: "hi" }),
    });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
