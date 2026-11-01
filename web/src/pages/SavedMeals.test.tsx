import { mcpSchemas } from "@macros/shared";
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedMeal } from "../api/diary-contract.ts";
import { SAVED_MEAL_ITEM_LIMIT, SAVED_MEAL_NAME_LIMIT } from "../lib/saved-meals.ts";
import {
  ACCOUNT,
  entry,
  food,
  makeDay,
  NOW,
  nutrients,
  savedMeal,
  savedMealItem,
  savedMealList,
  TODAY,
  uid,
  undoResult,
} from "../test/diary.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";

const OATS = savedMealItem({
  food_label: "Porridge oats",
  quantity: { grams: 50 },
  conversion: { basis: "mass", amount: 50, via: "direct", serving_id: null, grams_per_ml: null },
  nutrients: nutrients({ energy_kcal: 187, protein_g: 6.5, carbohydrate_g: 30, fat_g: 4 }),
});
const BREAD = savedMealItem({
  food_label: "Wholemeal bread",
  quantity: { serving_id: uid("s-slice"), count: 2 },
  serving_label: "1 slice",
  conversion: { basis: "mass", amount: 80, via: "serving", serving_id: uid("s-slice"), grams_per_ml: null },
  nutrients: nutrients({ energy_kcal: 192, protein_g: 8.8, carbohydrate_g: 32, fat_g: 2.4 }),
});
const YOGURT = savedMealItem({
  food_label: "Greek style yogurt",
  quantity: { grams: 150 },
  conversion: { basis: "mass", amount: 150, via: "direct", serving_id: null, grams_per_ml: null },
  nutrients: nutrients({ energy_kcal: 134, protein_g: null, carbohydrate_g: 6, fat_g: 10 }),
});
const CHICKEN = savedMealItem({
  food_label: "Cooked chicken breast",
  quantity: { grams: 150 },
  unavailable: "food_not_found",
  conversion: null,
  nutrients: null,
});

const BREAKFAST = savedMeal({ name: "Weekday breakfast", items: [OATS, BREAD] });
const YOGURT_BOWL = savedMeal({ name: "Yogurt bowl", items: [OATS, YOGURT] });
const WRAP = savedMeal({ name: "Chicken salad wrap", items: [BREAD, CHICKEN] });

const BUTTER = food({
  food_id: uid("food-butter"),
  name: "Pure Irish butter",
  brand: "Kerrygold",
  per_100: nutrients({ energy_kcal: 740, protein_g: 0.5, carbohydrate_g: 0.5, fat_g: 82 }),
  servings: [{ serving_id: uid("s-portion"), label: "1 portion", grams: 10, ml: null }],
  food_revision: "fp-butter",
});

const DAY = makeDay(TODAY);
const ADD_LUNCH = `/diary/${TODAY}/add?meal=lunch`;

function logResult(meal: SavedMeal, diaryMeal = "lunch") {
  const entries = meal.items.map((item) =>
    entry({ food_label: item.food_label, meal: diaryMeal as "lunch", food_id: item.food_id }),
  );
  const day = makeDay(TODAY, { entries });
  return json({
    operation_id: uid("op-log-saved"),
    date: TODAY,
    time_zone: day.time_zone,
    items: entries.map((logged, index) => ({
      ...logged,
      revision_changed: false,
      saved_meal_item_id: meal.items[index]?.item_id,
    })),
    days: [{ date: TODAY, totals: day.totals, remaining: day.remaining }],
    saved_meal_id: meal.saved_meal_id,
    saved_meal_version: meal.version,
    changed_items: [],
  });
}

function routes(overrides = {}) {
  return mockFetch({
    "GET /api/account": json(ACCOUNT),
    "GET /api/saved-meals": savedMealList([BREAKFAST, WRAP]),
    [`GET /api/diary/days/${TODAY}`]: json(DAY),
    ...overrides,
  });
}

describe("saved meals in Add food", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("reaches the Saved meals tab with the arrow keys and explains an empty list", async () => {
    routes({ "GET /api/saved-meals": savedMealList([]), "GET /api/foods/mine": json({ foods: [] }) });
    const { user } = renderApp(ADD_LUNCH);

    await user.click(await screen.findByRole("tab", { name: "My foods" }));
    await user.keyboard("{ArrowRight}");
    const tab = screen.getByRole("tab", { name: "Saved meals" });
    expect(tab).toHaveAttribute("aria-selected", "true");
    expect(tab).toHaveFocus();

    expect(await screen.findByRole("heading", { name: "No saved meals yet" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Create saved meal" })).toHaveAttribute(
      "href",
      `/foods/saved-meals/new?date=${TODAY}&meal=lunch`,
    );
    expect(screen.queryByRole("link", { name: "Manage" })).not.toBeInTheDocument();
  });

  it("lists saved meals with totals, completeness, and the ones that cannot be logged", async () => {
    routes({ "GET /api/saved-meals": savedMealList([BREAKFAST, YOGURT_BOWL, WRAP]) });
    renderApp(`${ADD_LUNCH}&tab=saved`);

    expect(await screen.findByText("3 saved meals. Totals use current food data.")).toBeInTheDocument();
    const breakfast = screen.getByRole("button", { name: /Weekday breakfast/ });
    expect(breakfast).toHaveTextContent("2 items · P 15 g · C 62 g · F 6 g");
    expect(breakfast).toHaveTextContent("379kcal");
    expect(screen.getByRole("button", { name: /Yogurt bowl/ })).toHaveTextContent(
      "P at least 7 g · C 36 g · F 14 gProtein unknown for 1 item",
    );
    const wrap = screen.getByRole("button", { name: /Chicken salad wrap/ });
    expect(wrap).toHaveTextContent("Cannot log: 1 item unavailable");
    expect(wrap).toHaveTextContent("at least192kcal");
    expect(screen.getByRole("link", { name: "Manage" })).toHaveAttribute("href", "/foods?tab=saved");
  });

  it("logs a saved meal to the diary meal the user chose, and undoes the whole log", async () => {
    const fetch = routes({
      "POST /api/diary/log-saved-meal": logResult(BREAKFAST, "dinner"),
      "POST /api/diary/undo": undoResult(DAY, uid("op-undo"), uid("op-log-saved")),
    });
    const { user, router } = renderApp(`${ADD_LUNCH}&tab=saved`);

    await user.click(await screen.findByRole("button", { name: /Weekday breakfast/ }));
    const card = screen.getByRole("region", { name: "Selected saved meal" });
    const items = within(card).getByRole("list", { name: "Items" });
    expect(
      within(items)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Porridge oats50 g187 kcal", "Wholemeal bread2 × 1 slice (40 g)192 kcal"]);
    expect(within(card).getByText("379 kcal")).toBeInTheDocument();
    expect(within(card).getByLabelText("Diary meal")).toHaveValue("lunch");
    expect(within(card).queryByLabelText(/date/i)).not.toBeInTheDocument();

    await user.selectOptions(within(card).getByLabelText("Diary meal"), "Dinner");
    await user.click(within(card).getByRole("button", { name: "Log saved meal" }));

    await waitFor(() => expect(router.state.location.pathname).toBe(`/diary/${TODAY}`));
    expect(await screen.findByText("Logged Weekday breakfast, 2 items.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/log-saved-meal")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      saved_meal_id: BREAKFAST.saved_meal_id,
      version: 1,
      date: TODAY,
      diary_meal: "dinner",
    });

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Undone.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/undo")[0]?.body).toMatchObject({
      operation_id: uid("op-log-saved"),
    });
  });

  it("names the items whose unknown nutrients make a total a minimum", async () => {
    routes({ "GET /api/saved-meals": savedMealList([YOGURT_BOWL]) });
    const { user } = renderApp(`${ADD_LUNCH}&tab=saved`);

    await user.click(await screen.findByRole("button", { name: /Yogurt bowl/ }));
    expect(
      screen.getByText("Protein is unknown for Greek style yogurt, so the protein total is a minimum."),
    ).toBeInTheDocument();
    expect(screen.getByText("≥ 6.5 g")).toBeInTheDocument();
  });

  it("disables the log while an item is unavailable, and offers to replace it", async () => {
    const fetch = routes();
    const { user } = renderApp(`${ADD_LUNCH}&tab=saved`);

    await user.click(await screen.findByRole("button", { name: /Chicken salad wrap/ }));
    const card = screen.getByRole("region", { name: "Selected saved meal" });
    expect(within(card).getByText("Unavailable")).toBeInTheDocument();
    expect(
      within(card).getByText("This food is no longer in the food database, so it cannot be logged."),
    ).toBeInTheDocument();
    expect(
      within(card).getByText(
        "You cannot log this saved meal until you replace Cooked chicken breast. The totals leave that item out.",
      ),
    ).toBeInTheDocument();
    const log = within(card).getByRole("button", { name: "Log saved meal" });
    expect(log).toBeDisabled();
    expect(log).toHaveAccessibleDescription("Replace the unavailable item first.");
    expect(within(card).getByRole("link", { name: "Replace Cooked chicken breast" })).toHaveAttribute(
      "href",
      `/foods/saved-meals/${WRAP.saved_meal_id}?date=${TODAY}&meal=lunch&replace=${CHICKEN.item_id}`,
    );
    await user.click(log);
    expect(fetch.find("POST", "/api/diary/log-saved-meal")).toHaveLength(0);
  });

  it("reloads the saved meals when the log answers that the saved meal changed", async () => {
    let lists = 0;
    routes({
      "GET /api/saved-meals": () => {
        lists++;
        return savedMealList([lists === 1 ? BREAKFAST : { ...BREAKFAST, version: 2 }]);
      },
      "POST /api/diary/log-saved-meal": json({ error: "version_conflict", current_version: 2 }, 409),
    });
    const { user } = renderApp(`${ADD_LUNCH}&tab=saved`);

    await user.click(await screen.findByRole("button", { name: /Weekday breakfast/ }));
    await user.click(screen.getByRole("button", { name: "Log saved meal" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This saved meal changed in another tab. The page now shows the latest version.",
    );
    await waitFor(() => expect(lists).toBe(2));
  });

  it("opens My foods on the Saved meals tab from Manage", async () => {
    routes();
    const { user, router } = renderApp(`${ADD_LUNCH}&tab=saved`);

    await user.click(await screen.findByRole("link", { name: "Manage" }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/foods"));
    expect(screen.getByRole("tab", { name: "Saved meals" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("Weekday breakfast")).toBeInTheDocument();
  });
});

describe("the saved meal editor", () => {
  it("creates a saved meal from Add food and returns with it selected, keeping the date and diary meal", async () => {
    const created = savedMeal({
      name: "Toast and butter",
      items: [savedMealItem({ food_label: "Pure Irish butter", food_id: uid("food-butter") })],
    });
    const fetch = routes({
      "GET /api/foods/search": json({ foods: [BUTTER] }),
      "POST /api/saved-meals": json({
        operation_id: uid("op-create"),
        saved_meal: created,
        from_diary: null,
        quick_add_entry_ids: [],
      }),
      "GET /api/saved-meals": savedMealList([BREAKFAST, created]),
    });
    const { user, router } = renderApp(`/diary/${TODAY}/add?meal=lunch&tab=saved`);

    await user.click(await screen.findByRole("link", { name: "Create saved meal" }));
    expect(await screen.findByRole("heading", { name: "New saved meal" })).toBeInTheDocument();
    expect(screen.getByText("From Add to lunch · Mon 26 Oct 2026")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await user.type(screen.getByLabelText("Name"), "Toast and butter");

    await user.click(screen.getByRole("button", { name: "Add item" }));
    expect(await screen.findByRole("heading", { name: "Add item to Toast and butter" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Saved meals" })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Search foods"), "kerrygold");
    await user.click(await screen.findByRole("button", { name: /Pure Irish butter/ }));
    await user.selectOptions(screen.getByLabelText("Serving"), "Grams");
    await user.clear(screen.getByLabelText("Grams"));
    await user.type(screen.getByLabelText("Grams"), "10");
    await user.click(screen.getByRole("button", { name: "Add to saved meal" }));

    const item = await screen.findByRole("group", { name: "Pure Irish butter" });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Items" })).toHaveFocus());
    expect(within(item).getByText("Kerrygold · 74 kcal")).toBeInTheDocument();
    expect(screen.getByText("1 of 20")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Totals" })).getByText("74 kcal")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/log-foods")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(router.state.location.pathname).toBe(`/diary/${TODAY}/add`));
    expect(router.state.location.search).toEqual({
      meal: "lunch",
      tab: "saved",
      saved_meal: created.saved_meal_id,
    });
    expect(fetch.find("POST", "/api/saved-meals")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      name: "Toast and butter",
      items: [{ food_id: uid("food-butter"), grams: 10 }],
    });
    const card = await screen.findByRole("region", { name: "Selected saved meal" });
    expect(within(card).getByText("Toast and butter")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Add to lunch" })).toBeInTheDocument();
  });

  it("edits quantities and removes an item, sending the kept item ids and the version", async () => {
    const fetch = routes({
      "GET /api/saved-meals": savedMealList([BREAKFAST]),
      [`GET /api/saved-meals/${YOGURT_BOWL.saved_meal_id}`]: json(YOGURT_BOWL),
      [`PATCH /api/saved-meals/${YOGURT_BOWL.saved_meal_id}`]: json({ ...YOGURT_BOWL, version: 2 }),
    });
    const { user, router } = renderApp(`/foods/saved-meals/${YOGURT_BOWL.saved_meal_id}`);

    const oats = await screen.findByRole("group", { name: "Porridge oats" });
    expect(screen.getByRole("heading", { name: "Edit saved meal" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(within(oats).getByLabelText("Serving")).toHaveDisplayValue("Grams");
    await user.clear(within(oats).getByLabelText("Grams"));
    await user.type(within(oats).getByLabelText("Grams"), "100");
    // 187 kcal for 50 g, so 374 kcal for 100 g.
    expect(within(oats).getByText("374 kcal")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove Greek style yogurt" }));
    expect(screen.queryByRole("group", { name: "Greek style yogurt" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Totals" })).getByText("374 kcal")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/foods"));
    expect(fetch.find("PATCH", `/api/saved-meals/${YOGURT_BOWL.saved_meal_id}`)[0]?.body).toEqual({
      version: 1,
      items: [{ item_id: OATS.item_id, food_id: OATS.food_id, grams: 100 }],
    });
  });

  it("steps a serving count and sends only the new name when the items stay the same", async () => {
    const fetch = routes({
      [`GET /api/saved-meals/${BREAKFAST.saved_meal_id}`]: json(BREAKFAST),
      [`PATCH /api/saved-meals/${BREAKFAST.saved_meal_id}`]: json({ ...BREAKFAST, version: 2 }),
    });
    const { user } = renderApp(`/foods/saved-meals/${BREAKFAST.saved_meal_id}`);

    const bread = await screen.findByRole("group", { name: "Wholemeal bread" });
    expect(within(bread).getByLabelText("Serving")).toHaveDisplayValue("1 slice (40 g)");
    await user.click(within(bread).getByRole("button", { name: "More servings" }));
    expect(within(bread).getByText("240 kcal")).toBeInTheDocument();
    await user.click(within(bread).getByRole("button", { name: "Fewer servings" }));
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Workday breakfast");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(fetch.find("PATCH", `/api/saved-meals/${BREAKFAST.saved_meal_id}`)).toHaveLength(1),
    );
    expect(fetch.find("PATCH", `/api/saved-meals/${BREAKFAST.saved_meal_id}`)[0]?.body).toEqual({
      version: 1,
      name: "Workday breakfast",
    });
  });

  it("stops at a version conflict until the user reloads the saved meal", async () => {
    let reads = 0;
    const fetch = routes({
      [`GET /api/saved-meals/${BREAKFAST.saved_meal_id}`]: () => {
        reads++;
        return json(reads === 1 ? BREAKFAST : { ...BREAKFAST, name: "Weekday breakfast v2", version: 3 });
      },
      [`PATCH /api/saved-meals/${BREAKFAST.saved_meal_id}`]: json(
        { error: "version_conflict", current_version: 3 },
        409,
      ),
    });
    const { user } = renderApp(`/foods/saved-meals/${BREAKFAST.saved_meal_id}`);

    await user.type(await screen.findByLabelText("Name"), " plus");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Not saved. This saved meal changed in another tab. Reload to see the latest version, then make your change again.",
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Reload" }));
    expect(await screen.findByDisplayValue("Weekday breakfast v2")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Name"), "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(fetch.find("PATCH", `/api/saved-meals/${BREAKFAST.saved_meal_id}`)).toHaveLength(2),
    );
    expect(fetch.find("PATCH", `/api/saved-meals/${BREAKFAST.saved_meal_id}`)[1]?.body).toEqual({
      version: 3,
      name: "Weekday breakfast v2!",
    });
  });

  it("replaces an unavailable item from Add food and returns with the saved meal selected", async () => {
    const fixed = savedMeal({
      name: "Chicken salad wrap",
      version: 2,
      items: [BREAD, savedMealItem({ food_label: "Pure Irish butter", food_id: uid("food-butter") })],
    });
    let lists = 0;
    const fetch = routes({
      "GET /api/saved-meals": () => {
        lists++;
        return savedMealList([lists === 1 ? WRAP : fixed]);
      },
      [`GET /api/saved-meals/${WRAP.saved_meal_id}`]: json(WRAP),
      "GET /api/foods/search": json({ foods: [BUTTER] }),
      [`PATCH /api/saved-meals/${WRAP.saved_meal_id}`]: json(fixed),
    });
    const { user, router } = renderApp(`${ADD_LUNCH}&tab=saved`);

    await user.click(await screen.findByRole("button", { name: /Chicken salad wrap/ }));
    await user.click(screen.getByRole("link", { name: "Replace Cooked chicken breast" }));

    expect(await screen.findByRole("heading", { name: "Replace Cooked chicken breast" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search foods"), "butter");
    await user.click(await screen.findByRole("button", { name: /Pure Irish butter/ }));
    await user.click(screen.getByRole("button", { name: "Replace item" }));

    await waitFor(() => expect(router.state.location.pathname).toBe(`/diary/${TODAY}/add`));
    expect(router.state.location.search).toEqual({
      meal: "lunch",
      tab: "saved",
      saved_meal: WRAP.saved_meal_id,
    });
    expect(fetch.find("PATCH", `/api/saved-meals/${WRAP.saved_meal_id}`)[0]?.body).toEqual({
      version: 1,
      items: [
        { item_id: BREAD.item_id, food_id: BREAD.food_id, serving_id: uid("s-slice"), count: 2 },
        { food_id: uid("food-butter"), serving_id: uid("s-portion"), count: 1 },
      ],
    });
    const card = await screen.findByRole("region", { name: "Selected saved meal" });
    expect(within(card).getByRole("button", { name: "Log saved meal" })).toBeEnabled();
  });
});

describe("saved meals in My foods", () => {
  it("deletes a saved meal after an inline confirmation", async () => {
    let lists = 0;
    const fetch = routes({
      "GET /api/saved-meals": () => {
        lists++;
        return savedMealList(lists === 1 ? [BREAKFAST, WRAP] : [WRAP]);
      },
      [`DELETE /api/saved-meals/${BREAKFAST.saved_meal_id}`]: json({
        saved_meal_id: BREAKFAST.saved_meal_id,
        version: 2,
        deleted: true,
      }),
    });
    const { user } = renderApp("/foods?tab=saved");

    expect(await screen.findByText("2 items · 379 kcal")).toBeInTheDocument();
    expect(screen.getByText("1 item unavailable")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Edit Weekday breakfast" })).toHaveAttribute(
      "href",
      `/foods/saved-meals/${BREAKFAST.saved_meal_id}`,
    );
    expect(screen.getByRole("link", { name: "Create saved meal" })).toHaveAttribute(
      "href",
      "/foods/saved-meals/new",
    );

    await user.click(screen.getByRole("button", { name: "Delete Weekday breakfast" }));
    const confirm = screen.getByRole("group", {
      name: "Delete Weekday breakfast? Entries you already logged from it stay in your diary. You cannot undo a delete.",
    });
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(fetch.find("DELETE", `/api/saved-meals/${BREAKFAST.saved_meal_id}`)).toHaveLength(0);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Delete Weekday breakfast" })).toHaveFocus(),
    );

    await user.click(screen.getByRole("button", { name: "Delete Weekday breakfast" }));
    await user.click(screen.getByRole("button", { name: "Delete saved meal" }));

    expect(await screen.findByText("Deleted Weekday breakfast.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Weekday breakfast")).not.toBeInTheDocument());
    expect(fetch.find("DELETE", `/api/saved-meals/${BREAKFAST.saved_meal_id}`)[0]?.body).toEqual({
      version: 1,
    });
  });

  it("moves between Foods and Saved meals with the arrow keys", async () => {
    routes({ "GET /api/foods/mine": json({ foods: [] }) });
    const { user } = renderApp("/foods");

    await user.click(await screen.findByRole("tab", { name: "Foods" }));
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Saved meals" })).toHaveFocus();
    expect(await screen.findByText("Weekday breakfast")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Create saved meal" })).toBeInTheDocument();
  });
});

describe("Add to Saved meals from the diary", () => {
  const BREAD_ENTRY = entry({
    food_label: "Brennans wholemeal bread",
    meal: "lunch",
    quantity: { serving_id: uid("s-slice"), count: 2 },
    serving_label: "1 slice (40 g)",
    nutrients: nutrients({ energy_kcal: 192, protein_g: 8.8, carbohydrate_g: 32, fat_g: 2.4 }),
  });
  const SOUP = entry({
    food_label: "Chicken and bacon soup",
    meal: "lunch",
    quantity: { grams: 400 },
    nutrients: nutrients({ energy_kcal: 417, protein_g: 13.6, carbohydrate_g: 34.8, fat_g: 25.2 }),
  });
  const SCONE = entry({
    food_label: "Coffee shop scone",
    meal: "lunch",
    food_id: null,
    quantity: null,
    nutrients: nutrients({ energy_kcal: 410 }),
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("saves the foods of a diary meal, lists the left-out quick adds, and confirms without an undo", async () => {
    const day = makeDay(TODAY, { entries: [BREAD_ENTRY, SOUP, SCONE] });
    const created = savedMeal({ name: "Lunch, 26 Oct", items: [BREAD] });
    const fetch = routes({
      [`GET /api/diary/days/${TODAY}`]: json(day),
      "POST /api/saved-meals": json({
        operation_id: uid("op-create"),
        saved_meal: created,
        from_diary: { date: TODAY, time_zone: "Europe/Dublin", diary_meal: "lunch" },
        quick_add_entry_ids: [SCONE.entry_id],
      }),
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    const menu = await screen.findByRole("button", { name: "Lunch options" });
    await user.click(menu);
    await user.click(screen.getByRole("button", { name: "Add to Saved meals" }));

    const sheet = screen.getByRole("dialog", { name: "Add lunch to Saved meals" });
    expect(within(sheet).getByText("Mon 26 Oct 2026 · 2 foods")).toBeInTheDocument();
    const name = within(sheet).getByLabelText("Name");
    expect(name).toHaveValue("Lunch, 26 Oct");
    expect(name).toHaveFocus();
    expect(
      within(within(sheet).getByRole("list", { name: "Items to save" })).getAllByRole("listitem"),
    ).toHaveLength(2);
    expect(within(sheet).getByText("609 kcal")).toBeInTheDocument();
    expect(
      within(sheet).getByText(
        "Left out 1 quick-add entry: Coffee shop scone, 410 kcal. A saved meal holds foods only.",
      ),
    ).toBeInTheDocument();

    await user.click(within(sheet).getByRole("button", { name: "Add to Saved meals" }));

    expect(await screen.findByText("Added Lunch, 26 Oct to Saved meals.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(menu).toHaveFocus();
    expect(fetch.find("POST", "/api/saved-meals")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      name: "Lunch, 26 Oct",
      from_date: TODAY,
      diary_meal: "lunch",
    });
  });

  it("explains a name that another saved meal has", async () => {
    routes({
      [`GET /api/diary/days/${TODAY}`]: json(makeDay(TODAY, { entries: [BREAD_ENTRY] })),
      "POST /api/saved-meals": json({ error: "name_taken" }, 409),
    });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Lunch options" }));
    await user.click(screen.getByRole("button", { name: "Add to Saved meals" }));
    await user.click(screen.getByRole("button", { name: "Add to Saved meals" }));

    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent(
      "Another saved meal has this name. Choose a different name.",
    );
  });

  it("says there is nothing to save when the diary meal has only quick adds, and closes with Escape", async () => {
    const fetch = routes({ [`GET /api/diary/days/${TODAY}`]: json(makeDay(TODAY, { entries: [SCONE] })) });
    const { user } = renderApp(`/diary/${TODAY}`);

    const menu = await screen.findByRole("button", { name: "Lunch options" });
    await user.click(menu);
    await user.click(screen.getByRole("button", { name: "Add to Saved meals" }));

    const sheet = screen.getByRole("dialog", { name: "Add lunch to Saved meals" });
    const alert = within(sheet).getByRole("alert");
    expect(alert).toHaveTextContent(
      "There is nothing to save. Lunch has no food entries, and a saved meal holds foods only.",
    );
    expect(alert).toHaveFocus();
    expect(within(sheet).getByText("Coffee shop scone")).toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Add to Saved meals" })).not.toBeInTheDocument();
    expect(within(sheet).getByRole("link", { name: "Create saved meal" })).toHaveAttribute(
      "href",
      `/foods/saved-meals/new?date=${TODAY}&meal=lunch`,
    );

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(menu).toHaveFocus();
    expect(fetch.find("POST", "/api/saved-meals")).toHaveLength(0);
  });

  it("says a diary meal with more than 20 foods cannot be saved as it is", async () => {
    const many = Array.from({ length: 21 }, (_, index) =>
      entry({ food_label: `Snack ${index + 1}`, meal: "snacks" }),
    );
    routes({ [`GET /api/diary/days/${TODAY}`]: json(makeDay(TODAY, { entries: many })) });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Snacks options" }));
    await user.click(screen.getByRole("button", { name: "Add to Saved meals" }));

    const sheet = screen.getByRole("dialog", { name: "Add snacks to Saved meals" });
    expect(within(sheet).getByText("Mon 26 Oct 2026 · 21 foods")).toBeInTheDocument();
    expect(within(sheet).getByRole("alert")).toHaveTextContent(
      "Snacks has 21 foods. A saved meal holds at most 20, so you cannot save this one as it is.",
    );
    expect(within(sheet).queryByLabelText("Name")).not.toBeInTheDocument();
  });

  it("keeps focus inside the sheet", async () => {
    routes({ [`GET /api/diary/days/${TODAY}`]: json(makeDay(TODAY, { entries: [BREAD_ENTRY] })) });
    const { user } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Lunch options" }));
    await user.click(screen.getByRole("button", { name: "Add to Saved meals" }));
    const sheet = screen.getByRole("dialog");
    expect(within(sheet).getByLabelText("Name")).toHaveFocus();
    await user.keyboard("{Shift>}{Tab}{Tab}{/Shift}");
    expect(within(sheet).getByRole("button", { name: "Add to Saved meals" })).toHaveFocus();
    await user.keyboard("{Tab}");
    expect(within(sheet).getByRole("button", { name: "Close" })).toHaveFocus();
  });
});

it("keeps the saved meal limits in step with the shared schemas", () => {
  expect(SAVED_MEAL_ITEM_LIMIT).toBe(mcpSchemas.MAX_SAVED_MEAL_ITEMS);
  expect(SAVED_MEAL_NAME_LIMIT).toBe(mcpSchemas.SAVED_MEAL_NAME_MAX);
});
