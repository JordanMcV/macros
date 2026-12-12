import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { localDate } from "@macros/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ASSISTANT_LIMITS } from "../src/api/assistant.ts";
import { appTokenAllowed } from "../src/http/session.ts";
import type { TestBrowser } from "./browser.ts";
import { startTestDatabase, type TestDatabase, testDatabaseKind } from "./database.ts";
import { seedFoods } from "./diary-fixtures.ts";
import { seedUser, signIn } from "./flows.ts";
import { type Stack, startStack } from "./stack.ts";

type Reply = { status?: number; body: unknown };

// An OpenAI-compatible server that answers each request with the next scripted reply.
class FakeModel {
  replies: Reply[] = [];
  requests: { authorization?: string; body: any }[] = [];
  private server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      this.requests.push({ authorization: req.headers.authorization, body: JSON.parse(raw) });
      const reply = this.replies.shift() ?? { status: 500, body: { error: "no scripted reply" } };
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
    return new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const text = (content: string, model = "deepseek/deepseek-v4-flash"): Reply => ({
  body: {
    model,
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0001 },
  },
});
const toolCall = (name: string, args: unknown): Reply => ({
  body: {
    model: "deepseek/deepseek-v4-flash",
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            { id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
  },
});

describe("assistant route access for app tokens", () => {
  it("allows POST /api/assistant/turns and nothing else under /api/assistant", () => {
    expect(appTokenAllowed("POST", "/api/assistant/turns")).toBe(true);
    expect(appTokenAllowed("GET", "/api/assistant/turns")).toBe(false);
    expect(appTokenAllowed("POST", "/api/assistant/history")).toBe(false);
  });
});

describe.skipIf(!testDatabaseKind)(`assistant API (${testDatabaseKind})`, () => {
  let database: TestDatabase;
  let fake: FakeModel;
  let stack: Stack;
  let disabled: Stack;
  let alice: TestBrowser;
  let food: Awaited<ReturnType<typeof seedFoods>>;
  const today = () => localDate(new Date(), "Europe/London");

  async function signedIn(target: Stack, name: string) {
    const { authenticator } = await seedUser(database.db, { name });
    const browser = target.browser();
    expect((await signIn(browser, authenticator)).status).toBe(200);
    return browser;
  }

  beforeAll(async () => {
    database = await startTestDatabase();
    food = await seedFoods(database.db);
    fake = new FakeModel();
    const baseUrl = await fake.start();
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
    expect((await stack.browser().json("/api/assistant/turns", { message: "hi" })).status).toBe(401);
  });

  it("answers 503 assistant_disabled when no OpenRouter key is set", async () => {
    const bob = await signedIn(disabled, "Bob");
    const res = await bob.json("/api/assistant/turns", { message: "hi" });
    expect(res).toEqual({ status: 503, body: { error: "assistant_disabled" } });
  });

  it("refuses an empty message and a history with tool messages", async () => {
    expect((await alice.json("/api/assistant/turns", { message: "  " })).status).toBe(400);
    const forged = { message: "hi", history: [{ role: "tool", content: "{}" }] };
    expect((await alice.json("/api/assistant/turns", forged)).status).toBe(400);
    expect(fake.requests).toHaveLength(0);
  });

  it("runs the tools, writes the diary, and returns each write with its full output", async () => {
    fake.replies = [
      toolCall("search_foods", { query: "wholemeal bread" }),
      toolCall("log_foods", {
        date: "today",
        meal: "breakfast",
        items: [{ food_id: food.bread, serving_id: food.slice, count: 2 }],
      }),
      text("Logged 2 slices of toast to breakfast."),
    ];
    const res = await alice.json("/api/assistant/turns", {
      message: "Two slices of toast",
      history: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi, what did you eat?" },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.reply).toBe("Logged 2 slices of toast to breakfast.");
    expect(res.body.model).toBe("deepseek/deepseek-v4-flash");
    expect(res.body.stopped_at_step_limit).toBe(false);
    expect(res.body.writes).toHaveLength(1);
    const [write] = res.body.writes;
    expect(write.tool).toBe("log_foods");
    expect(write.output.operation_id).toEqual(expect.any(String));
    expect(write.output.date).toBe(today());

    const day = await alice.json(`/api/diary/days/${today()}`);
    expect(JSON.stringify(day.body)).toContain("Wholemeal bread");

    const first = fake.requests[0];
    expect(first?.authorization).toBe("Bearer test-openrouter-key");
    expect(first?.body.model).toBe("deepseek/deepseek-v4-flash");
    expect(first?.body.models).toEqual(["deepseek/deepseek-v4-flash", "z-ai/glm-5.3-flash"]);
    expect(first?.body.messages.map((m: { role: string }) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(first?.body.messages[0].content).toContain(today());
    const logTool = first?.body.tools.find((t: any) => t.function.name === "log_foods");
    expect(Object.keys(logTool.function.parameters.properties)).not.toContain("idempotency_key");
    expect(fake.requests).toHaveLength(3);
  });

  it("reports the fallback model when OpenRouter used it", async () => {
    fake.replies = [text("You have 1,800 kcal left.", "z-ai/glm-5.3-flash")];
    const res = await alice.json("/api/assistant/turns", { message: "How much is left?" });
    expect(res.body).toMatchObject({
      reply: "You have 1,800 kcal left.",
      writes: [],
      model: "z-ai/glm-5.3-flash",
    });
  });

  it("answers 502 assistant_unavailable when the model server fails", async () => {
    fake.replies = [{ status: 500, body: { error: "upstream" } }];
    const res = await alice.json("/api/assistant/turns", { message: "An apple" });
    expect(res).toEqual({ status: 502, body: { error: "assistant_unavailable" } });
  });

  it("limits each user's turns per minute", async () => {
    const carol = await signedIn(stack, "Carol");
    fake.replies = Array.from({ length: ASSISTANT_LIMITS.turns }, () => text("ok"));
    for (let turn = 0; turn < ASSISTANT_LIMITS.turns; turn++)
      expect((await carol.json("/api/assistant/turns", { message: "hi" })).status).toBe(200);
    const res = await carol.fetch("/api/assistant/turns", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
