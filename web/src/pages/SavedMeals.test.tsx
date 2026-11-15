import { mcpSchemas } from "@macros/shared";
import { focusManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Entry, Meal, SavedMealDetail as SavedMeal } from "../api/diary-contract.ts";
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

const SLICE = { serving_id: uid("s-slice"), label: "1 slice", grams: 40, ml: null };

const OATS = savedMealItem({
  food_label: "Porridge oats",
  quantity: { grams: 50 },
  per_100: nutrients({ energy_kcal: 374, protein_g: 13, carbohydrate_g: 60, fat_g: 8 }),
});
const BREAD = savedMealItem({
  food_label: "Wholemeal bread",
  quantity: { serving_id: SLICE.serving_id, count: 2 },
  servings: [SLICE],
  per_100: nutrients({ energy_kcal: 240, protein_g: 11, carbohydrate_g: 40, fat_g: 3 }),
});
const YOGURT = savedMealItem({
  food_label: "Greek style yogurt",
  quantity: { grams: 150 },
  per_100: nutrients({ energy_kcal: 89.4, protein_g: null, carbohydrate_g: 4, fat_g: 6.7 }),
});
const CHICKEN = savedMealItem({
  food_label: "Cooked chicken breast",
  quantity: { grams: 150 },
  unavailable: "food_not_found",
});
const HAM = savedMealItem({
  food_label: "Cooked ham",
  quantity: { grams: 30 },
  unavailable: "food_not_found",
});
// 1 g each of foods with 60 kcal per 100 g: 0.6 kcal each, which rounds to 1, but 1.2 kcal together.
const LEMON = savedMealItem({
  food_label: "Lemon juice",
  quantity: { grams: 1 },
  per_100: nutrients({ energy_kcal: 60, protein_g: 0.4, carbohydrate_g: 12, fat_g: 0.2 }),
});
const LIME = savedMealItem({
  food_label: "Lime juice",
  quantity: { grams: 1 },
  per_100: nutrients({ energy_kcal: 60, protein_g: 0.4, carbohydrate_g: 12, fat_g: 0.2 }),
});

const BREAKFAST = savedMeal({ name: "Weekday breakfast", items: [OATS, BREAD] });
const YOGURT_BOWL = savedMeal({ name: "Yogurt bowl", items: [OATS, YOGURT] });
const WRAP = savedMeal({ name: "Chicken salad wrap", items: [BREAD, CHICKEN] });
const PLATTER = savedMeal({ name: "Ham and chicken platter", items: [CHICKEN, BREAD, HAM] });
const DRESSING = savedMeal({ name: "Citrus dressing", items: [LEMON, LIME] });

const BUTTER = food({
  food_id: uid("food-butter"),
  name: "Pure Irish butter",
  brand: "Kerrygold",
  per_100: nutrients({ energy_kcal: 740, protein_g: 0.5, carbohydrate_g: 0.5, fat_g: 82 }),
  servings: [{ serving_id: uid("s-portion"), label: "1 portion", grams: 10, ml: null }],
  food_revision: "fp-butter",
});
const BUTTER_ITEM = savedMealItem({
  food_label: "Pure Irish butter",
  food_id: BUTTER.food_id,
  quantity: { serving_id: uid("s-portion"), count: 1 },
  servings: BUTTER.servings,
  per_100: BUTTER.per_100,
});

const DAY = makeDay(TODAY);
const ADD_LUNCH = `/diary/${TODAY}/add?meal=lunch`;

// The entries a log of the saved meal makes, with the item's nutrients.
const loggedEntries = (meal: SavedMeal, diaryMeal: Meal) =>
  meal.items.map((item) =>
    entry({
      food_label: item.food_label,
      meal: diaryMeal,
      food_id: item.food_id,
      quantity: item.quantity,
      nutrients: item.nutrients ?? nutrients({}),
    }),
  );

function logResult(meal: SavedMeal, entries: Entry[]) {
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

// The window loses and gets focus again, as when the user comes back from another tab.
function refocusWindow() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

afterEach(() => focusManager.setFocused(undefined));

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
    const tab = screen.getByRole("tab", { name: "Meals" });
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
    expect(breakfast).toHaveTextContent("379 kcal");
    expect(screen.getByRole("button", { name: /Yogurt bowl/ })).toHaveTextContent(
      "P at least 7 g · C 36 g · F 14 gProtein unknown for 1 item",
    );
    const wrap = screen.getByRole("button", { name: /Chicken salad wrap/ });
    expect(wrap).toHaveTextContent("Cannot log: 1 item unavailable");
    expect(wrap).toHaveTextContent("192 kcal");
    expect(wrap).not.toHaveTextContent("at least192");
    expect(screen.getByRole("link", { name: "Manage" })).toHaveAttribute("href", "/foods?tab=saved");
  });

  it("filters saved meals by name and food names with the search text", async () => {
    routes({ "GET /api/saved-meals": savedMealList([BREAKFAST, YOGURT_BOWL, WRAP]) });
    const { user } = renderApp(`${ADD_LUNCH}&tab=saved`);

    await screen.findByText("3 saved meals. Totals use current food data.");
    await user.type(screen.getByLabelText("Search foods"), "chicken");
    expect(screen.getByRole("tab", { name: "Meals" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("1 saved meal. Totals use current food data.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Chicken salad wrap/ })).toBeInTheDocument();

    await user.clear(screen.getByLabelText("Search foods"));
    await user.type(screen.getByLabelText("Search foods"), "oats");
    expect(screen.getByText("2 saved meals. Totals use current food data.")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Search foods"), " pizza");
    expect(screen.getByText("No saved meals match your search.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "No saved meals yet" })).not.toBeInTheDocument();
  });

  it("logs a saved meal to the diary meal the user chose, and undoes the whole log", async () => {
    // The diary as the server holds it: the log adds the entries, the undo removes them.
    const entries = loggedEntries(BREAKFAST, "dinner");
    let day = DAY;
    const fetch = routes({
      [`GET /api/diary/days/${TODAY}`]: () => json(day),
      "POST /api/diary/log-saved-meal": () => {
        day = makeDay(TODAY, { entries });
        return logResult(BREAKFAST, entries);
      },
      "POST /api/diary/undo": () => {
        day = DAY;
        return undoResult(DAY, uid("op-undo"), uid("op-log-saved"));
      },
    });
    const { user, router } = renderApp(`${ADD_LUNCH}&tab=saved`);

    await user.click(await screen.findByRole("button", { name: /Weekday breakfast/ }));
    const card = screen.getByRole("dialog");
    const items = within(card).getByRole("list", { name: "Items" });
    expect(
      within(items)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Porridge oats50 g187 kcal", "Wholemeal bread2 × 1 slice (40 g)192 kcal"]);
    expect(within(card).getByText("379 kcal")).toBeInTheDocument();
    expect(within(card).getByLabelText("Meal")).toHaveValue("lunch");
    expect(within(card).queryByLabelText(/date/i)).not.toBeInTheDocument();

    await user.selectOptions(within(card).getByLabelText("Meal"), "Dinner");
    await user.click(within(card).getByRole("button", { name: /^Log to/ }));

    await waitFor(() => expect(router.state.location.pathname).toBe(`/diary/${TODAY}`));
    expect(await screen.findByText("Logged Weekday breakfast, 2 items.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/log-saved-meal")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      saved_meal_id: BREAKFAST.saved_meal_id,
      version: 1,
      date: TODAY,
      diary_meal: "dinner",
    });
    const dinner = await screen.findByRole("region", { name: "Dinner" });
    expect(await within(dinner).findByText("Porridge oats")).toBeInTheDocument();
    expect(within(dinner).getByText("Wholemeal bread")).toBeInTheDocument();
    expect(dinner.querySelector(".meal__kcal")).toHaveTextContent("379 kcal");
    expect(
      within(screen.getByRole("region", { name: "Day summary" })).getByText("1,821"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Undone.")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/undo")[0]?.body).toMatchObject({
      operation_id: uid("op-log-saved"),
    });
    await waitFor(() => expect(within(dinner).queryByText("Porridge oats")).not.toBeInTheDocument());
    expect(dinner.querySelector(".meal__kcal")).toHaveTextContent("0 kcal");
    expect(
      within(screen.getByRole("region", { name: "Day summary" })).queryByText("1,821"),
    ).not.toBeInTheDocument();
  });

  it("opens a saved meal in a sheet, and Close returns focus to its row", async () => {
    routes();
    const { user } = renderApp(`${ADD_LUNCH}&tab=saved`);

    const row = await screen.findByRole("button", { name: /Weekday breakfast/ });
    await user.click(row);
    const sheet = screen.getByRole("dialog", { name: "Weekday breakfast" });
    expect(within(sheet).getByRole("button", { name: "Log to lunch · 379 kcal" })).toBeEnabled();

    await user.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(row).toHaveFocus());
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
    const card = screen.getByRole("dialog");
    expect(within(card).getByText("Unavailable")).toBeInTheDocument();
    expect(
      within(card).getByText("This food is no longer in the food database, so it cannot be logged."),
    ).toBeInTheDocument();
    expect(
      within(card).getByText(
        "You cannot log this saved meal until you replace Cooked chicken breast. The totals leave that item out.",
      ),
    ).toBeInTheDocument();
    const log = within(card).getByRole("button", { name: /^Log to/ });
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
    await user.click(screen.getByRole("button", { name: "Log to lunch · 379 kcal" }));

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
    await user.clear(screen.getByLabelText("Amount in grams"));
    await user.type(screen.getByLabelText("Amount in grams"), "10");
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
    const card = await screen.findByRole("dialog", { name: "Toast and butter" });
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
    await user.clear(within(oats).getByLabelText("Amount in grams"));
    await user.type(within(oats).getByLabelText("Amount in grams"), "100");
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
    const card = await screen.findByRole("dialog", { name: WRAP.name });
    expect(within(card).getByRole("button", { name: /^Log to/ })).toBeEnabled();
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

  it("labels the totals as diary values, and keeps focus in the sheet while the save runs", async () => {
    let answer = (_: unknown) => {};
    const created = savedMeal({ name: "Lunch, 26 Oct", items: [BREAD] });
    const fetch = routes({
      [`GET /api/diary/days/${TODAY}`]: json(makeDay(TODAY, { entries: [BREAD_ENTRY] })),
      "POST /api/saved-meals": () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    const { user, container } = renderApp(`/diary/${TODAY}`);

    await user.click(await screen.findByRole("button", { name: "Lunch options" }));
    await user.click(screen.getByRole("button", { name: "Add to Saved meals" }));
    const sheet = screen.getByRole("dialog");
    expect(sheet.querySelector("dl")).toHaveAttribute("aria-label", "Totals from your diary");
    expect(
      within(sheet).getByText(
        "These totals are the values in your diary. When you log the saved meal later, it uses current food data, so the values can be different.",
      ),
    ).toBeInTheDocument();
    expect(container).toHaveAttribute("inert");

    const submit = within(sheet).getByRole("button", { name: "Add to Saved meals" });
    await user.click(submit);
    // A browser moves focus off a button that becomes disabled; jsdom does not, so check the cause.
    expect(submit).toHaveFocus();
    expect(submit).toBeEnabled();
    expect(submit).toHaveAttribute("aria-disabled", "true");
    await user.click(submit);
    expect(fetch.find("POST", "/api/saved-meals")).toHaveLength(1);

    act(() =>
      answer(
        json({
          operation_id: uid("op-create"),
          saved_meal: created,
          from_diary: null,
          quick_add_entry_ids: [],
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(container).not.toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "Lunch options" })).toHaveFocus();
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

describe("the saved meal editor, against changes elsewhere", () => {
  const detailPath = (meal: SavedMeal) => `/api/saved-meals/${meal.saved_meal_id}`;

  it("previews quantities at full precision, not from the rounded item values", async () => {
    routes({ [`GET ${detailPath(DRESSING)}`]: json(DRESSING) });
    const { user } = renderApp(`/foods/saved-meals/${DRESSING.saved_meal_id}`);

    const lemon = await screen.findByRole("group", { name: "Lemon juice" });
    expect(within(lemon).getByText("1 kcal")).toBeInTheDocument();
    // 0.6 + 0.6 kcal is 1.2 kcal, not the 2 kcal of the rounded rows.
    const totals = screen.getByRole("region", { name: "Totals" });
    expect(within(totals).getByText("1 kcal")).toBeInTheDocument();

    await user.clear(within(lemon).getByLabelText("Amount in grams"));
    await user.type(within(lemon).getByLabelText("Amount in grams"), "100");
    expect(within(lemon).getByText("60 kcal")).toBeInTheDocument();
    expect(within(totals).getByText("61 kcal")).toBeInTheDocument();
  });

  it("offers the other servings of a kept item's food", async () => {
    const roll = { serving_id: uid("s-roll"), label: "1 roll", grams: 60, ml: null };
    const meal = savedMeal({
      name: "Rolls",
      items: [{ ...BREAD, servings: [SLICE, roll] }],
    });
    const fetch = routes({
      [`GET ${detailPath(meal)}`]: json(meal),
      [`PATCH ${detailPath(meal)}`]: json({ ...meal, version: 2 }),
    });
    const { user } = renderApp(`/foods/saved-meals/${meal.saved_meal_id}`);

    const bread = await screen.findByRole("group", { name: "Wholemeal bread" });
    await user.selectOptions(within(bread).getByLabelText("Serving"), "1 roll (60 g)");
    // 1 roll of 60 g at 240 kcal per 100 g.
    expect(within(bread).getByText("144 kcal")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fetch.find("PATCH", detailPath(meal))).toHaveLength(1));
    expect(fetch.find("PATCH", detailPath(meal))[0]?.body).toEqual({
      version: 1,
      items: [{ item_id: BREAD.item_id, food_id: BREAD.food_id, serving_id: uid("s-roll"), count: 1 }],
    });
  });

  it("keeps a changed draft when another tab saves a newer version, until the user reloads", async () => {
    let version = 1;
    routes({
      [`GET ${detailPath(BREAKFAST)}`]: () =>
        json(version === 1 ? BREAKFAST : { ...BREAKFAST, name: "Weekday breakfast v2", version }),
    });
    const { user } = renderApp(`/foods/saved-meals/${BREAKFAST.saved_meal_id}`);

    await user.type(await screen.findByLabelText("Name"), " plus");
    version = 2;
    refocusWindow();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Not saved. This saved meal changed in another tab.",
    );
    expect(screen.getByLabelText("Name")).toHaveValue("Weekday breakfast plus");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Reload" }));
    expect(await screen.findByDisplayValue("Weekday breakfast v2")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("takes a newer version at once when the draft has no changes", async () => {
    let version = 1;
    routes({
      [`GET ${detailPath(BREAKFAST)}`]: () =>
        json(version === 1 ? BREAKFAST : { ...BREAKFAST, name: "Weekday breakfast v2", version }),
    });
    renderApp(`/foods/saved-meals/${BREAKFAST.saved_meal_id}`);

    await screen.findByDisplayValue("Weekday breakfast");
    version = 2;
    refocusWindow();

    expect(await screen.findByDisplayValue("Weekday breakfast v2")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("closes the item picker with the browser's Back and keeps the draft, and asks before leaving", async () => {
    routes({ [`GET ${detailPath(BREAKFAST)}`]: json(BREAKFAST) });
    const { user, router } = renderApp(`/foods/saved-meals/${BREAKFAST.saved_meal_id}`);

    await user.type(await screen.findByLabelText("Name"), " plus");
    await user.click(screen.getByRole("button", { name: "Add item" }));
    expect(
      await screen.findByRole("heading", { name: "Add item to Weekday breakfast plus" }),
    ).toBeInTheDocument();
    expect(router.state.location.search).toMatchObject({ pick: "add" });

    act(() => router.history.back());
    expect(await screen.findByLabelText("Name")).toHaveValue("Weekday breakfast plus");
    expect(router.state.location.search).not.toHaveProperty("pick");
    await waitFor(() => expect(screen.getByRole("button", { name: "Add item" })).toHaveFocus());

    await user.click(screen.getByRole("button", { name: "Back to saved meals" }));
    const prompt = await screen.findByRole("alertdialog", {
      name: "Leave without saving? Your changes to this saved meal are lost.",
    });
    await user.click(within(prompt).getByRole("button", { name: "Stay" }));
    expect(router.state.location.pathname).toBe(`/foods/saved-meals/${BREAKFAST.saved_meal_id}`);
    expect(screen.getByLabelText("Name")).toHaveValue("Weekday breakfast plus");

    await user.click(screen.getByRole("button", { name: "Back to saved meals" }));
    await user.click(await screen.findByRole("button", { name: "Leave" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/foods"));
  });

  it("shows that the saved meal is gone when another tab deleted it, and reloads the list", async () => {
    let deleted = false;
    const fetch = routes({
      [`GET ${detailPath(BREAKFAST)}`]: () => (deleted ? json({ error: "not_found" }, 404) : json(BREAKFAST)),
    });
    const { user, queryClient } = renderApp("/foods?tab=saved");

    await user.click(await screen.findByRole("link", { name: "Edit Weekday breakfast" }));
    await screen.findByDisplayValue("Weekday breakfast");
    deleted = true;
    refocusWindow();

    expect(await screen.findByRole("alert")).toHaveTextContent("This saved meal no longer exists.");
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    expect(queryClient.getQueryState(["saved-meals", "list"])?.isInvalidated).toBe(true);
    // The first read and the one refetch, and no more: the gone saved meal is not read again.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fetch.find("GET", detailPath(BREAKFAST))).toHaveLength(2);
  });

  it("shows a version conflict in the item picker and blocks the replacement until the user reloads", async () => {
    let version = 1;
    let patches = 0;
    const fixed = savedMeal({ name: WRAP.name, version: 3, items: [BREAD, BUTTER_ITEM] });
    const fetch = routes({
      "GET /api/saved-meals": savedMealList([WRAP]),
      [`GET ${detailPath(WRAP)}`]: () => json({ ...WRAP, version }),
      "GET /api/foods/search": json({ foods: [BUTTER] }),
      [`PATCH ${detailPath(WRAP)}`]: () => {
        patches++;
        if (patches > 1) return json(fixed);
        version = 2;
        return json({ error: "version_conflict", current_version: 2 }, 409);
      },
    });
    const { user, router } = renderApp(
      `/foods/saved-meals/${WRAP.saved_meal_id}?date=${TODAY}&meal=lunch&replace=${CHICKEN.item_id}`,
    );

    await user.type(await screen.findByLabelText("Search foods"), "butter");
    await user.click(await screen.findByRole("button", { name: /Pure Irish butter/ }));
    await user.click(screen.getByRole("button", { name: "Replace item" }));

    const card = screen.getByRole("region", { name: "Selected food" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Not saved. This saved meal changed in another tab.",
    );
    // The chosen food stays, and cannot go out again until the user reloads.
    expect(within(card).getByText("Pure Irish butter")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Replace item" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Reload" }));
    expect(await screen.findByRole("heading", { name: "Replace Cooked chicken breast" })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());

    await user.type(screen.getByLabelText("Search foods"), "butter");
    await user.click(await screen.findByRole("button", { name: /Pure Irish butter/ }));
    await user.click(screen.getByRole("button", { name: "Replace item" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/diary/${TODAY}/add`));
    expect(
      fetch.find("PATCH", detailPath(WRAP)).map((call) => (call.body as { version: number }).version),
    ).toEqual([1, 2]);
  });

  it("replaces the first of two unavailable items and keeps the second marked", async () => {
    const fixed = savedMeal({ name: PLATTER.name, version: 2, items: [BUTTER_ITEM, BREAD, HAM] });
    let lists = 0;
    const fetch = routes({
      "GET /api/saved-meals": () => {
        lists++;
        return savedMealList([lists === 1 ? PLATTER : fixed]);
      },
      [`GET ${detailPath(PLATTER)}`]: json(PLATTER),
      "GET /api/foods/search": json({ foods: [BUTTER] }),
      [`PATCH ${detailPath(PLATTER)}`]: json(fixed),
    });
    const { user, router } = renderApp(`${ADD_LUNCH}&tab=saved`);

    await user.click(await screen.findByRole("button", { name: /Ham and chicken platter/ }));
    await user.click(screen.getByRole("link", { name: "Replace Cooked chicken breast" }));
    await user.type(await screen.findByLabelText("Search foods"), "butter");
    await user.click(await screen.findByRole("button", { name: /Pure Irish butter/ }));
    await user.click(screen.getByRole("button", { name: "Replace item" }));

    await waitFor(() => expect(router.state.location.pathname).toBe(`/diary/${TODAY}/add`));
    expect(fetch.find("PATCH", detailPath(PLATTER))[0]?.body).toEqual({
      version: 1,
      items: [
        { food_id: BUTTER.food_id, serving_id: uid("s-portion"), count: 1 },
        { item_id: BREAD.item_id, food_id: BREAD.food_id, serving_id: SLICE.serving_id, count: 2 },
        { item_id: HAM.item_id, food_id: HAM.food_id, grams: 30 },
      ],
    });
    const card = await screen.findByRole("dialog", { name: PLATTER.name });
    expect(await within(card).findByRole("link", { name: "Replace Cooked ham" })).toBeInTheDocument();
    expect(
      within(card).queryByRole("link", { name: "Replace Cooked chicken breast" }),
    ).not.toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /^Log to/ })).toBeDisabled();
  });

  it("reads the saved meals again when the window gets focus", async () => {
    const fetch = routes();
    renderApp(`${ADD_LUNCH}&tab=saved`);

    await screen.findByRole("button", { name: /Weekday breakfast/ });
    expect(fetch.find("GET", "/api/saved-meals")).toHaveLength(1);
    refocusWindow();
    await waitFor(() => expect(fetch.find("GET", "/api/saved-meals")).toHaveLength(2));
  });
});

describe("the saved meal editor, after the second review", () => {
  const detailPath = (meal: SavedMeal) => `/api/saved-meals/${meal.saved_meal_id}`;

  it("goes to sign-in when the session ends, even with unsaved changes", async () => {
    let signedOut = false;
    routes({
      [`GET ${detailPath(BREAKFAST)}`]: () =>
        signedOut ? json({ error: "unauthenticated" }, 401) : json(BREAKFAST),
    });
    const { user, router } = renderApp(`/foods/saved-meals/${BREAKFAST.saved_meal_id}`);

    await user.type(await screen.findByLabelText("Name"), " plus");
    signedOut = true;
    refocusWindow();

    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("keeps the food chosen in the picker when another tab saves a newer version", async () => {
    let version = 1;
    routes({
      "GET /api/saved-meals": savedMealList([WRAP]),
      [`GET ${detailPath(WRAP)}`]: () => json({ ...WRAP, version }),
      "GET /api/foods/search": json({ foods: [BUTTER] }),
    });
    const { user } = renderApp(
      `/foods/saved-meals/${WRAP.saved_meal_id}?date=${TODAY}&meal=lunch&replace=${CHICKEN.item_id}`,
    );

    await user.type(await screen.findByLabelText("Search foods"), "butter");
    await user.click(await screen.findByRole("button", { name: /Pure Irish butter/ }));
    const card = screen.getByRole("region", { name: "Selected food" });
    await user.click(within(card).getByRole("button", { name: "More servings" }));
    version = 2;
    refocusWindow();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Not saved. This saved meal changed in another tab.",
    );
    expect(card).toBeInTheDocument();
    expect(within(card).getByRole("spinbutton", { name: "Count" })).toHaveValue(1.5);
    expect(within(card).getByRole("button", { name: "Replace item" })).toBeDisabled();
  });

  it("keeps the unit an item was saved in among the options", async () => {
    const can = { serving_id: uid("s-can"), label: "1 can", grams: 206, ml: 200 };
    const soup = savedMealItem({
      food_label: "Tomato soup",
      basis: "volume",
      quantity: { grams: 206 },
      servings: [can],
      per_100: nutrients({ energy_kcal: 40, protein_g: 1, carbohydrate_g: 7, fat_g: 1 }),
    });
    const meal = savedMeal({ name: "Soup", items: [soup] });
    routes({ [`GET ${detailPath(meal)}`]: json(meal) });
    const { user } = renderApp(`/foods/saved-meals/${meal.saved_meal_id}`);

    const item = await screen.findByRole("group", { name: "Tomato soup" });
    const serving = within(item).getByLabelText("Serving");
    expect(serving).toHaveDisplayValue("Grams");
    expect(within(item).getByLabelText("Amount in grams")).toHaveValue(206);
    // 206 g at 1.03 g per ml is 200 ml, at 40 kcal per 100 ml.
    expect(within(item).getByText("80 kcal")).toBeInTheDocument();

    await user.selectOptions(serving, "Millilitres");
    await user.selectOptions(serving, "Grams");
    expect(serving).toHaveDisplayValue("Grams");
  });
});

describe("the item picker, against a newer version", () => {
  const detailPath = (meal: SavedMeal) => `/api/saved-meals/${meal.saved_meal_id}`;
  const newer = (version: number) => ({ ...BREAKFAST, name: "Weekday breakfast v2", version });

  it("takes a newer version while the picker is open with no food selected", async () => {
    let version = 1;
    const fetch = routes({
      [`GET ${detailPath(BREAKFAST)}`]: () => json(version === 1 ? BREAKFAST : newer(version)),
      [`PATCH ${detailPath(BREAKFAST)}`]: json(newer(3)),
      "GET /api/foods/search": json({ foods: [BUTTER] }),
    });
    const { user } = renderApp(`/foods/saved-meals/${BREAKFAST.saved_meal_id}`);

    await user.click(await screen.findByRole("button", { name: "Add item" }));
    await screen.findByRole("heading", { name: "Add item to Weekday breakfast" });
    version = 2;
    refocusWindow();

    expect(
      await screen.findByRole("heading", { name: "Add item to Weekday breakfast v2" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("Search foods"), "butter");
    await user.click(await screen.findByRole("button", { name: /Pure Irish butter/ }));
    await user.click(screen.getByRole("button", { name: "Add to saved meal" }));
    await screen.findByRole("group", { name: "Pure Irish butter" });
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fetch.find("PATCH", detailPath(BREAKFAST))).toHaveLength(1));
    expect(fetch.find("PATCH", detailPath(BREAKFAST))[0]?.body).toMatchObject({ version: 2 });
  });

  it("offers Reload in the picker when a newer version meets a changed draft, with no food selected", async () => {
    let version = 1;
    routes({
      [`GET ${detailPath(BREAKFAST)}`]: () => json(version === 1 ? BREAKFAST : newer(version)),
    });
    const { user } = renderApp(`/foods/saved-meals/${BREAKFAST.saved_meal_id}`);

    await user.type(await screen.findByLabelText("Name"), " plus");
    await user.click(screen.getByRole("button", { name: "Add item" }));
    await screen.findByRole("heading", { name: "Add item to Weekday breakfast plus" });
    version = 2;
    refocusWindow();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Not saved. This saved meal changed in another tab.",
    );
    expect(screen.queryByRole("region", { name: "Selected food" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reload" }));
    expect(
      await screen.findByRole("heading", { name: "Add item to Weekday breakfast v2" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });
});
