import { mcpSchemas } from "@macros/shared";
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Day } from "../api/diary-contract.ts";
import {
  ACCOUNT,
  entry,
  makeDay,
  NOW,
  nutrients,
  TODAY,
  uid,
  undoResult,
  writeResult,
} from "../test/diary.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";
import { DELETE_LIMIT } from "./Diary.tsx";

const OATS = entry({
  food_label: "Porridge oats",
  quantity: { grams: 50 },
  client: "Claude",
  nutrients: nutrients({ energy_kcal: 187, protein_g: 6.5, carbohydrate_g: 30, fat_g: 4 }),
});
const YOGURT = entry({
  food_label: "Greek style yogurt",
  quantity: { grams: 150 },
  nutrients: nutrients({ energy_kcal: 134, protein_g: null, carbohydrate_g: 6, fat_g: 10 }),
});
const BREAD = entry({
  food_label: "Brennans wholemeal bread",
  meal: "lunch",
  version: 3,
  quantity: { serving_id: uid("s-slice"), count: 2 },
  serving_label: "1 slice (40 g)",
  nutrients: nutrients({ energy_kcal: 192, protein_g: 8.8, carbohydrate_g: 32, fat_g: 2.4 }),
});

const DAY = makeDay(TODAY, { entries: [OATS, YOGURT, BREAD], water_ml: 1250, exercise_kcal: 0 });

function diaryRoutes(day: Day = DAY, overrides = {}) {
  return mockFetch({
    "GET /api/account": json(ACCOUNT),
    [`GET /api/diary/days/${day.date}`]: json(day),
    ...overrides,
  });
}

describe("day view", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("opens today from /diary in the profile time zone", async () => {
    diaryRoutes();
    const { router } = renderApp("/diary");

    expect(await screen.findByRole("region", { name: "Day summary" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/diary/${TODAY}`);
    expect(screen.getByRole("button", { name: "Mon 26 Oct 2026, choose a date" })).toBeInTheDocument();
  });

  it("shows remaining energy, macros with at-least wording, and a completeness notice", async () => {
    diaryRoutes();
    renderApp(`/diary/${TODAY}`);

    const summary = await screen.findByRole("region", { name: "Day summary" });
    // 2,200 - (187 + 134 + 192) = 1,687
    expect(within(summary).getByText("1,687")).toBeInTheDocument();
    expect(within(summary).getByText("kcal left")).toBeInTheDocument();
    expect(summary).toHaveTextContent("2,200 goal − 513 food + 0 exercise");
    expect(summary).toHaveTextContent("Proteinat least 15.3 / 160 g");
    expect(summary).toHaveTextContent("Carbs68 / 220 g");
    expect(
      within(summary).getByText("Protein is unknown for 1 entry, so that total is a minimum."),
    ).toBeInTheDocument();
  });

  it("lists entries by meal with quantity, client, and unknown nutrients", async () => {
    diaryRoutes();
    renderApp(`/diary/${TODAY}`);

    const breakfast = await screen.findByRole("region", { name: "Breakfast" });
    expect(breakfast.querySelector(".meal__kcal")).toHaveTextContent("321 kcal");
    expect(within(breakfast).getByText("50 g · via Claude")).toBeInTheDocument();
    expect(within(breakfast).getByText("150 g · web · protein unknown")).toBeInTheDocument();
    const lunch = screen.getByRole("region", { name: "Lunch" });
    expect(within(lunch).getByText("2 × 1 slice (40 g) · web")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Dinner" }).querySelector(".meal__kcal")).toHaveTextContent(
      "0 kcal",
    );
    expect(within(breakfast).getByRole("link", { name: "Add food to breakfast" })).toHaveAttribute(
      "href",
      `/diary/${TODAY}/add?meal=breakfast`,
    );
  });

  it("moves between days and back to today", async () => {
    diaryRoutes(DAY, { "GET /api/diary/days/2026-10-25": json(makeDay("2026-10-25")) });
    const { user, router } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("link", { name: "Previous day" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/diary/2026-10-25"));
    expect(await screen.findByRole("button", { name: "Sun 25 Oct 2026, choose a date" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Today" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/diary/${TODAY}`));
  });

  it("marks logged and completed days in the calendar and opens the chosen day", async () => {
    diaryRoutes(DAY, {
      "GET /api/diary/calendar": json({
        month: "2026-10",
        days: [
          { date: "2026-10-24", entries: 4, completed: true },
          { date: TODAY, entries: 3, completed: false },
        ],
      }),
      "GET /api/diary/days/2026-10-24": json(makeDay("2026-10-24", { completed: true })),
    });
    const { user, router } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: /choose a date/ }));
    const calendar = screen.getByRole("region", { name: "October 2026" });
    expect(
      await within(calendar).findByRole("button", { name: "Sat 24 Oct, 4 entries, complete" }),
    ).toBeInTheDocument();
    expect(within(calendar).getByRole("button", { name: "Mon 26 Oct, 3 entries, today" })).toHaveAttribute(
      "aria-current",
      "date",
    );
    await user.click(within(calendar).getByRole("button", { name: "Sat 24 Oct, 4 entries, complete" }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/diary/2026-10-24"));
    expect(await screen.findByText("Diary complete")).toBeInTheDocument();
  });

  it("edits an entry with its version, then undoes the change by operation id", async () => {
    const fetch = diaryRoutes(DAY, {
      "POST /api/diary/update-entry": writeResult(DAY, uid("op-edit")),
      "POST /api/diary/undo": undoResult(DAY, uid("op-undo"), uid("op-edit")),
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: /Brennans wholemeal bread/ }));
    const editor = screen.getByRole("form", { name: "Edit Brennans wholemeal bread" });
    await user.clear(within(editor).getByLabelText("Servings of 1 slice (40 g)"));
    await user.type(within(editor).getByLabelText("Servings of 1 slice (40 g)"), "3");
    await user.selectOptions(within(editor).getByLabelText("Meal"), "dinner");
    await user.click(within(editor).getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Updated Brennans wholemeal bread.")).toBeInTheDocument();
    const [update] = fetch.find("POST", "/api/diary/update-entry");
    expect(update?.body).toEqual({
      idempotency_key: expect.any(String),
      entry_id: BREAD.entry_id,
      version: 3,
      quantity: { serving_id: uid("s-slice"), count: 3 },
      meal: "dinner",
    });

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Undone.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/undo")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      operation_id: uid("op-edit"),
    });
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("explains a stale entry version", async () => {
    diaryRoutes(DAY, { "POST /api/diary/update-entry": json({ error: "version_conflict" }, 409) });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: /Porridge oats/ }));
    await user.clear(screen.getByLabelText("Amount in grams"));
    await user.type(screen.getByLabelText("Amount in grams"), "60");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Someone changed this entry meanwhile.");
  });

  it("deletes an entry", async () => {
    const fetch = diaryRoutes(DAY, { "POST /api/diary/delete-entries": writeResult(DAY, uid("op-delete")) });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: /Greek style yogurt/ }));
    await user.click(screen.getByRole("button", { name: "Delete" }));

    expect(await screen.findByText("Deleted Greek style yogurt.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/delete-entries")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      entry_ids: [YOGURT.entry_id],
    });
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
  });

  it("retries a lost write once with the same idempotency key", async () => {
    let attempts = 0;
    const fetch = diaryRoutes(DAY, {
      "POST /api/diary/delete-entries": () => {
        attempts++;
        if (attempts === 1) throw new TypeError("Failed to fetch");
        return writeResult(DAY, uid("op-delete"));
      },
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: /Porridge oats/ }));
    await user.click(screen.getByRole("button", { name: "Delete" }));

    expect(await screen.findByText("Deleted Porridge oats.", {}, { timeout: 4000 })).toBeInTheDocument();
    const [first, second] = fetch.find("POST", "/api/diary/delete-entries");
    expect(second?.body).toEqual(first?.body);
  });

  it("quick adds to a meal from its menu", async () => {
    const fetch = diaryRoutes(DAY, { "POST /api/diary/quick-add": writeResult(DAY, uid("op-quick")) });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Dinner options" }));
    await user.click(screen.getByRole("button", { name: "Quick add" }));
    const form = screen.getByRole("form", { name: "Quick add to dinner" });
    await user.type(within(form).getByLabelText("Label *"), "Takeaway curry");
    await user.type(within(form).getByLabelText("Energy, kcal *"), "850");
    await user.type(within(form).getByLabelText("Protein, g"), "35");
    await user.click(within(form).getByRole("button", { name: "Quick add" }));

    expect(await screen.findByText("Quick added Takeaway curry to dinner.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/quick-add")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      date: TODAY,
      meal: "dinner",
      label: "Takeaway curry",
      energy_kcal: 850,
      protein_g: 35,
    });
  });

  it("copies a meal from another date", async () => {
    const fetch = diaryRoutes(DAY, {
      "POST /api/diary/copy-meal": writeResult(DAY, uid("op-copy"), [OATS, YOGURT]),
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Breakfast options" }));
    await user.click(screen.getByRole("button", { name: "Copy from a date" }));
    const form = screen.getByRole("form", { name: "Copy breakfast from a date" });
    expect(within(form).getByLabelText("Copy breakfast from")).toHaveValue("2026-10-25");
    await user.click(within(form).getByRole("button", { name: "Copy" }));

    expect(await screen.findByText("Copied 2 entries to breakfast on Mon 26 Oct.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/copy-meal")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      from_date: "2026-10-25",
      to_date: TODAY,
      meal: "breakfast",
      to_meal: "breakfast",
    });
  });

  it("copies a meal to another date", async () => {
    const fetch = diaryRoutes(DAY, {
      "POST /api/diary/copy-meal": writeResult(DAY, uid("op-copy"), [BREAD]),
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Lunch options" }));
    await user.click(screen.getByRole("button", { name: "Copy to a date" }));
    await user.click(screen.getByRole("button", { name: "Copy" }));

    await screen.findByText("Copied 1 entry to lunch on Tue 27 Oct.");
    expect(fetch.find("POST", "/api/diary/copy-meal")[0]?.body).toMatchObject({
      from_date: TODAY,
      to_date: "2026-10-27",
    });
  });

  it("removes every entry of a meal after a confirmation", async () => {
    const fetch = diaryRoutes(DAY, { "POST /api/diary/delete-entries": writeResult(DAY, uid("op-remove")) });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Breakfast options" }));
    await user.click(screen.getByRole("button", { name: "Remove all" }));
    expect(
      screen.getByText("Remove all 2 entries from breakfast? You can undo this afterwards."),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove all" }));

    expect(await screen.findByText("Removed 2 entries from breakfast.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/delete-entries")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      entry_ids: [OATS.entry_id, YOGURT.entry_id],
    });
  });

  it("offers no copy-to or remove-all for an empty meal", async () => {
    diaryRoutes();
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Dinner options" }));
    expect(screen.getByRole("button", { name: "Copy to a date" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove all" })).toBeDisabled();
  });

  it("sets water, exercise, notes, and completion without an undo", async () => {
    const day = makeDay(TODAY, { water_ml: 1250 });
    const setDayResult = (body: Record<string, unknown>) =>
      json({
        operation_id: uid("op-day"),
        date: TODAY,
        time_zone: "Europe/Dublin",
        water_ml: (body.water_ml as number | undefined) ?? 1250,
        exercise_kcal: 0,
        completed: body.completed === true,
        edited_after_completion: false,
        day: { date: TODAY, totals: day.totals, remaining: day.remaining },
      });
    const fetch = diaryRoutes(day, {
      "POST /api/diary/set-day": (call: { body: unknown }) =>
        setDayResult(call.body as Record<string, unknown>),
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "+ 250 ml water" }));
    expect(await screen.findByText("Water 1,500 ml.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();

    await user.clear(screen.getByLabelText("Exercise"));
    await user.type(screen.getByLabelText("Exercise"), "300{Enter}");
    await screen.findByText("Exercise saved.");

    await user.type(screen.getByLabelText("Notes"), "Long run");
    await user.tab();
    await screen.findByText("Notes saved.");

    await user.click(screen.getByRole("button", { name: "Complete diary" }));
    await screen.findByText("Diary complete for Mon 26 Oct.");

    expect(fetch.find("POST", "/api/diary/set-day").map((call) => call.body)).toEqual([
      { idempotency_key: expect.any(String), date: TODAY, water_ml: 1500 },
      { idempotency_key: expect.any(String), date: TODAY, exercise_kcal: 300 },
      { idempotency_key: expect.any(String), date: TODAY, notes: "Long run" },
      { idempotency_key: expect.any(String), date: TODAY, completed: true },
    ]);
  });

  it("sends an explicit 0 exercise on a day without a manual value, and nothing for a bare blur", async () => {
    const day = makeDay(TODAY, {});
    const fetch = diaryRoutes(day, {
      "POST /api/diary/set-day": json({
        operation_id: uid("op-day"),
        date: TODAY,
        time_zone: "Europe/Dublin",
        water_ml: null,
        exercise_kcal: 0,
        completed: false,
        edited_after_completion: false,
        day: { date: TODAY, totals: day.totals, remaining: day.remaining },
      }),
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    const field = await screen.findByLabelText("Exercise");
    expect(field).toHaveValue(0);
    await user.click(field);
    await user.tab();
    expect(fetch.find("POST", "/api/diary/set-day")).toHaveLength(0);

    await user.clear(field);
    await user.type(field, "0{Enter}");
    await screen.findByText("Exercise saved.");
    expect(fetch.find("POST", "/api/diary/set-day").map((call) => call.body)).toEqual([
      { idempotency_key: expect.any(String), date: TODAY, exercise_kcal: 0 },
    ]);
  });

  it("says when a date has no goal", async () => {
    diaryRoutes(makeDay(TODAY, { entries: [OATS], goal: null }));
    renderApp(`/diary/${TODAY}`);

    const summary = await screen.findByRole("region", { name: "Day summary" });
    expect(within(summary).getByText("No goal for this date.", { exact: false })).toBeInTheDocument();
    expect(within(summary).getByRole("link", { name: "Set a goal" })).toHaveAttribute("href", "/goals");
  });

  it("shows an invalid date as not found", async () => {
    mockFetch({});
    renderApp("/diary/2026-02-30");

    expect(await screen.findByRole("heading", { name: "Page not found" })).toBeInTheDocument();
  });

  it("resends the submitted request on retry, even when the form changed meanwhile", async () => {
    let attempts = 0;
    let firstFailed = () => {};
    const failed = new Promise<void>((resolve) => {
      firstFailed = resolve;
    });
    const fetch = diaryRoutes(DAY, {
      "POST /api/diary/update-entry": () => {
        attempts++;
        if (attempts === 1) {
          firstFailed();
          throw new TypeError("Failed to fetch");
        }
        return writeResult(DAY, uid("op-edit"));
      },
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: /Brennans wholemeal bread/ }));
    const count = screen.getByLabelText("Servings of 1 slice (40 g)");
    await user.clear(count);
    await user.type(count, "3");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await failed;
    await user.clear(count);
    await user.type(count, "7");

    await screen.findByText("Updated Brennans wholemeal bread.", {}, { timeout: 4000 });
    const [first, second] = fetch.find("POST", "/api/diary/update-entry");
    expect(second?.body).toEqual(first?.body);
    expect(first?.body).toMatchObject({ quantity: { serving_id: uid("s-slice"), count: 3 } });
  });

  it("reloads the entry after a version conflict and saves against the fresh version", async () => {
    let version = 3;
    const current = () =>
      makeDay(TODAY, {
        entries: [
          OATS,
          YOGURT,
          { ...BREAD, version, quantity: { serving_id: uid("s-slice"), count: version === 3 ? 2 : 5 } },
        ],
      });
    const fetch = diaryRoutes(DAY, {
      [`GET /api/diary/days/${TODAY}`]: () => json(current()),
      "POST /api/diary/update-entry": (call: { body: unknown }) => {
        if ((call.body as { version: number }).version === 3) {
          version = 4;
          return json({ error: "version_conflict", message: "stale" }, 409);
        }
        return writeResult(current(), uid("op-edit"));
      },
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: /Brennans wholemeal bread/ }));
    await user.clear(screen.getByLabelText("Servings of 1 slice (40 g)"));
    await user.type(screen.getByLabelText("Servings of 1 slice (40 g)"), "3");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The editor now shows the latest version.");
    await waitFor(() => expect(screen.getByLabelText("Servings of 1 slice (40 g)")).toHaveValue(5));
    await user.clear(screen.getByLabelText("Servings of 1 slice (40 g)"));
    await user.type(screen.getByLabelText("Servings of 1 slice (40 g)"), "6");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await screen.findByText("Updated Brennans wholemeal bread.");
    expect(fetch.find("POST", "/api/diary/update-entry").map((call) => call.body)).toEqual([
      expect.objectContaining({ version: 3, quantity: { serving_id: uid("s-slice"), count: 3 } }),
      expect.objectContaining({ version: 4, quantity: { serving_id: uid("s-slice"), count: 6 } }),
    ]);
  });

  it("lets a failed notes save be sent again with the same text", async () => {
    let attempts = 0;
    const day = makeDay(TODAY);
    const fetch = diaryRoutes(day, {
      "POST /api/diary/set-day": () => {
        attempts++;
        if (attempts === 1) return json({ error: "internal" }, 500);
        return json({
          operation_id: uid("op-day"),
          date: TODAY,
          time_zone: "Europe/Dublin",
          water_ml: null,
          exercise_kcal: null,
          completed: false,
          edited_after_completion: false,
          day: { date: TODAY, totals: day.totals, remaining: day.remaining },
        });
      },
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.type(await screen.findByLabelText("Notes"), "Long run");
    await user.tab();
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong.");
    await user.click(screen.getByLabelText("Notes"));
    await user.tab();

    await screen.findByText("Notes saved.");
    expect(
      fetch.find("POST", "/api/diary/set-day").map((call) => (call.body as { notes: string }).notes),
    ).toEqual(["Long run", "Long run"]);
  });

  it("sends the latest notes after an earlier save settles, even when they equal the saved value", async () => {
    const day = makeDay(TODAY);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reply = () =>
      json({
        operation_id: uid("op-day"),
        date: TODAY,
        time_zone: "Europe/Dublin",
        water_ml: null,
        exercise_kcal: null,
        completed: false,
        edited_after_completion: false,
        day: { date: TODAY, totals: day.totals, remaining: day.remaining },
      });
    let calls = 0;
    const fetch = diaryRoutes(day, {
      "POST /api/diary/set-day": async () => {
        calls++;
        if (calls === 1) await gate;
        return reply();
      },
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    const notes = await screen.findByLabelText("Notes");
    await user.type(notes, "Long run");
    await user.tab();
    await user.clear(notes);
    await user.tab();
    expect(fetch.find("POST", "/api/diary/set-day")).toHaveLength(1);
    release();

    await waitFor(() => expect(fetch.find("POST", "/api/diary/set-day")).toHaveLength(2));
    const [first, second] = fetch
      .find("POST", "/api/diary/set-day")
      .map((call) => call.body as Record<string, unknown>);
    expect(first).toMatchObject({ notes: "Long run" });
    expect(second).toMatchObject({ notes: null });
    expect(second?.idempotency_key).not.toBe(first?.idempotency_key);
  });

  it("sends a cleared note after a save whose responses were both lost, and reloads the day", async () => {
    const day = makeDay(TODAY);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    // The first save and its retry commit on the server, but neither response arrives.
    const fetch = diaryRoutes(day, {
      "POST /api/diary/set-day": async () => {
        calls++;
        if (calls === 1) await gate;
        if (calls <= 2) throw new TypeError("Failed to fetch");
        return json({
          operation_id: uid("op-day"),
          date: TODAY,
          time_zone: "Europe/Dublin",
          water_ml: null,
          exercise_kcal: null,
          completed: false,
          edited_after_completion: false,
          day: { date: TODAY, totals: day.totals, remaining: day.remaining },
        });
      },
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    const notes = await screen.findByLabelText("Notes");
    await user.type(notes, "Long run");
    await user.tab();
    await user.clear(notes);
    await user.tab();
    const dayReads = fetch.find("GET", `/api/diary/days/${TODAY}`).length;
    release();

    await waitFor(() => expect(fetch.find("POST", "/api/diary/set-day")).toHaveLength(3), { timeout: 4000 });
    const [first, retry, clear] = fetch
      .find("POST", "/api/diary/set-day")
      .map((call) => call.body as Record<string, unknown>);
    expect(retry).toEqual(first);
    expect(clear).toMatchObject({ notes: null });
    expect(clear?.idempotency_key).not.toBe(first?.idempotency_key);
    await waitFor(() =>
      expect(fetch.find("GET", `/api/diary/days/${TODAY}`).length).toBeGreaterThan(dayReads),
    );
  });

  it("words an overage with unknown energy as a minimum", async () => {
    diaryRoutes(
      makeDay(TODAY, {
        entries: [
          entry({ food_label: "Big dinner", meal: "dinner", nutrients: nutrients({ energy_kcal: 2300 }) }),
          entry({ food_label: "Mystery snack", meal: "snacks", nutrients: nutrients({ energy_kcal: null }) }),
        ],
      }),
    );
    renderApp(`/diary/${TODAY}`);

    const summary = await screen.findByRole("region", { name: "Day summary" });
    expect(within(summary).getByText("kcal over")).toBeInTheDocument();
    expect(summary).toHaveTextContent("at least 100kcal over");
    expect(summary).toHaveTextContent("2,200 goal − at least 2,300 food + 0 exercise");
  });

  it("redoes an undo, and undoes the redo, by the operation ids the service returns", async () => {
    const undoOf = (operationId: string) => uid(`undo-of-${operationId}`);
    const fetch = diaryRoutes(DAY, {
      "POST /api/diary/delete-entries": writeResult(DAY, uid("op-delete")),
      "POST /api/diary/undo": (call: { body: unknown }) => {
        const target = (call.body as { operation_id: string }).operation_id;
        return undoResult(DAY, undoOf(target), target);
      },
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: /Greek style yogurt/ }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Undone.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Redo" }));
    expect(await screen.findByText("Redone.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByText("Undone.");

    expect(
      fetch
        .find("POST", "/api/diary/undo")
        .map((call) => (call.body as { operation_id: string }).operation_id),
    ).toEqual([uid("op-delete"), undoOf(uid("op-delete")), undoOf(undoOf(uid("op-delete")))]);
  });

  it("keeps the toast of a newer change when an older undo answers late", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    diaryRoutes(DAY, {
      "POST /api/diary/delete-entries": (call: { body: unknown }) =>
        writeResult(DAY, uid(`op-${(call.body as { entry_ids: string[] }).entry_ids[0]}`)),
      "POST /api/diary/undo": async () => {
        await gate;
        return undoResult(DAY, uid("op-undo"), uid(`op-${YOGURT.entry_id}`));
      },
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: /Greek style yogurt/ }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await user.click(screen.getByRole("button", { name: /Porridge oats/ }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Deleted Porridge oats.")).toBeInTheDocument();
    release();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText("Deleted Porridge oats.")).toBeInTheDocument();
    expect(screen.queryByText("Undone.")).not.toBeInTheDocument();
  });

  it("limits Remove all to one delete operation of at most 50 entries", async () => {
    const many = Array.from({ length: DELETE_LIMIT + 1 }, (_, index) =>
      entry({ food_label: `Sweet ${index}`, meal: "snacks", nutrients: nutrients({ energy_kcal: 10 }) }),
    );
    diaryRoutes(makeDay(TODAY, { entries: many }));
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Snacks options" }));
    expect(screen.getByRole("button", { name: "Remove all" })).toBeDisabled();
    expect(
      screen.getByText("Remove all works for up to 50 entries. Delete some entries one by one first."),
    ).toBeInTheDocument();
    expect(DELETE_LIMIT).toBe(mcpSchemas.MAX_DELETE_ENTRIES);
  });

  it("moves focus into the meal panel the user opened", async () => {
    diaryRoutes();
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Lunch options" }));
    await user.click(screen.getByRole("button", { name: "Quick add" }));
    expect(screen.getByLabelText("Label *")).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Lunch options" })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Lunch options" }));
    await user.click(screen.getByRole("button", { name: "Copy from a date" }));
    expect(screen.getByLabelText("Copy lunch from")).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await user.click(screen.getByRole("button", { name: "Lunch options" }));
    await user.click(screen.getByRole("button", { name: "Remove all" }));
    expect(screen.getByText(/Remove all 1 entry from lunch\?/)).toHaveFocus();
  });
});
