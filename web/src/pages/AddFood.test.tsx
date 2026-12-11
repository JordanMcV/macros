import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT, food, makeDay, NOW, nutrients, TODAY, uid, writeResult } from "../test/diary.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";

const BREAD = food({ name: "Wholemeal bread, sliced pan", logged_before: true });
const THICK = food({
  food_id: uid("food-thick"),
  name: "Wholemeal bread, thick sliced",
  servings: [{ serving_id: uid("s-thick"), label: "1 slice", grams: 50, ml: null }],
  quality_notes: ["Fibre and salt unknown"],
});
const MILK = food({
  food_id: uid("food-milk"),
  name: "Semi-skimmed milk",
  brand: null,
  basis: "volume",
  per_100: nutrients({ energy_kcal: 47, protein_g: 3.5, carbohydrate_g: 4.8, fat_g: 1.7 }),
  servings: [],
  source: "cofid",
  source_revision: null,
  food_revision: "fp-milk",
});

const DAY = makeDay(TODAY);
const ADD_LUNCH = `/diary/${TODAY}/add?meal=lunch`;

function addRoutes(overrides = {}) {
  return mockFetch({
    "GET /api/account": json(ACCOUNT),
    "GET /api/foods/search": json({ foods: [BREAD, THICK] }),
    "GET /api/foods/pairings": json({ slots: 0, foods: [] }),
    "POST /api/diary/log-foods": writeResult(DAY, uid("op-log"), []),
    [`GET /api/diary/days/${TODAY}`]: json(DAY),
    ...overrides,
  });
}

describe("add food", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("searches, previews a serving with the shared rounding, and logs it", async () => {
    const fetch = addRoutes();
    const { user, router } = renderApp(ADD_LUNCH);

    expect(await screen.findByRole("heading", { name: "Add to lunch" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search foods"), "brennans");
    expect(await screen.findByText("2 results. Pick the one that matches your label.")).toBeInTheDocument();
    expect(fetch.find("GET", "/api/foods/search")[0]?.url).toBe("/api/foods/search?q=brennans&limit=20");
    expect(screen.getByText("Fibre and salt unknown")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Wholemeal bread, sliced pan/ }));
    const card = screen.getByRole("dialog");
    expect(within(card).getByText(/· Logged before$/)).toBeInTheDocument();
    expect(within(card).getByLabelText("Serving")).toHaveDisplayValue("1 slice (40 g)");
    await user.click(within(card).getByRole("button", { name: "More servings" }));
    await user.click(within(card).getByRole("button", { name: "More servings" }));
    // 2 slices of 40 g at 240 kcal, 11 g protein, 40 g carbs, 3 g fat per 100 g.
    expect(within(card).getByText("192 kcal")).toBeInTheDocument();
    expect(within(card).getByText("8.8 g")).toBeInTheDocument();
    expect(within(card).getByText("32.0 g")).toBeInTheDocument();
    expect(within(card).getByText("2.4 g")).toBeInTheDocument();

    await user.click(within(card).getByRole("button", { name: /^Add to lunch/ }));

    await waitFor(() => expect(router.state.location.pathname).toBe(`/diary/${TODAY}`));
    expect(await screen.findByText("Added Wholemeal bread, sliced pan to lunch.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
    expect(fetch.find("POST", "/api/diary/log-foods")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      date: TODAY,
      meal: "lunch",
      items: [
        { food_id: uid("food-bread"), food_revision: "fp-bread-7", serving_id: uid("s-slice"), count: 2 },
      ],
    });
  });

  it("sends the food's fingerprint as food_revision, never its source revision", async () => {
    const fetch = addRoutes({
      "GET /api/foods/search": json({
        foods: [{ ...BREAD, source_revision: "off-2026-10", food_revision: "fp-new" }],
      }),
    });
    const { user } = renderApp(ADD_LUNCH);

    await user.type(await screen.findByLabelText("Search foods"), "brennans");
    await user.click(await screen.findByRole("button", { name: /Wholemeal bread, sliced pan/ }));
    await user.click(screen.getByRole("button", { name: /^Add to lunch/ }));

    await screen.findByText("Added Wholemeal bread, sliced pan to lunch.");
    expect(fetch.find("POST", "/api/diary/log-foods")[0]?.body).toMatchObject({
      items: [{ food_id: uid("food-bread"), food_revision: "fp-new" }],
    });
  });

  it("logs grams when the user picks the basis unit", async () => {
    const fetch = addRoutes();
    const { user } = renderApp(ADD_LUNCH);

    await user.type(await screen.findByLabelText("Search foods"), "brennans");
    await user.click(await screen.findByRole("button", { name: /Wholemeal bread, sliced pan/ }));
    await user.selectOptions(screen.getByLabelText("Serving"), "Grams");
    await user.clear(screen.getByLabelText("Amount in grams"));
    await user.type(screen.getByLabelText("Amount in grams"), "150");
    expect(screen.getByText("360 kcal")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Add to lunch/ }));

    await screen.findByText("Added Wholemeal bread, sliced pan to lunch.");
    expect(fetch.find("POST", "/api/diary/log-foods")[0]?.body).toMatchObject({
      items: [{ food_id: uid("food-bread"), food_revision: "fp-bread-7", grams: 150 }],
    });
  });

  it("logs millilitres for a volume food without servings", async () => {
    const fetch = addRoutes({ "GET /api/foods/search": json({ foods: [MILK] }) });
    const { user } = renderApp(`/diary/${TODAY}/add?meal=breakfast`);

    await user.type(await screen.findByLabelText("Search foods"), "milk");
    await user.click(await screen.findByRole("button", { name: /Semi-skimmed milk/ }));
    await user.clear(screen.getByLabelText("Amount in millilitres"));
    await user.type(screen.getByLabelText("Amount in millilitres"), "200");
    expect(screen.getByText("94 kcal")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Add to breakfast/ }));

    await screen.findByText("Added Semi-skimmed milk to breakfast.");
    expect(fetch.find("POST", "/api/diary/log-foods")[0]?.body).toMatchObject({
      meal: "breakfast",
      items: [{ food_id: uid("food-milk"), food_revision: "fp-milk", millilitres: 200 }],
    });
  });

  it("searches by barcode when the input is a barcode", async () => {
    const fetch = addRoutes();
    const { user } = renderApp(ADD_LUNCH);

    await user.type(await screen.findByLabelText("Search foods"), "5011038130019");

    await screen.findByText("2 results. Pick the one that matches your label.");
    expect(fetch.find("GET", "/api/foods/search")[0]?.url).toBe(
      "/api/foods/search?barcode=5011038130019&limit=20",
    );
  });

  it("starts recent foods at the last quantity, and moves between tabs with the arrow keys", async () => {
    const fetch = addRoutes({
      "GET /api/foods/recent": json({
        foods: [
          {
            food: BREAD,
            last_quantity: { serving_id: uid("s-slice"), count: 3 },
            last_logged_at: NOW.toISOString(),
          },
        ],
      }),
      "GET /api/foods/frequent": json({ foods: [] }),
    });
    const { user } = renderApp(ADD_LUNCH);

    const search = await screen.findByRole("tab", { name: "Search" });
    await user.click(search);
    await user.keyboard("{ArrowRight}");
    const recent = screen.getByRole("tab", { name: "Recent" });
    expect(recent).toHaveAttribute("aria-selected", "true");
    expect(recent).toHaveFocus();

    await user.click(await screen.findByRole("button", { name: /Wholemeal bread, sliced pan/ }));
    expect(screen.getByRole("spinbutton", { name: "Count" })).toHaveValue(3);
    expect(screen.getByText("288 kcal")).toBeInTheDocument();

    await user.keyboard("{Shift>}{Tab}{/Shift}");
    await user.click(screen.getByRole("tab", { name: "Recent" }));
    await user.keyboard("{ArrowRight}");
    expect(await screen.findByText("Nothing logged yet.")).toBeInTheDocument();
    expect(fetch.find("GET", "/api/foods/frequent")).toHaveLength(1);
  });

  it("filters the other tabs by the search text, and clears it", async () => {
    addRoutes({
      "GET /api/foods/recent": json({
        foods: [BREAD, MILK].map((listed) => ({
          food: listed,
          last_quantity: { grams: 100 },
          last_logged_at: NOW.toISOString(),
        })),
      }),
      "GET /api/foods/mine": json({ foods: [THICK] }),
    });
    const { user } = renderApp(ADD_LUNCH);

    await user.click(await screen.findByRole("tab", { name: "Recent" }));
    expect(await screen.findByRole("button", { name: /Semi-skimmed milk/ })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search foods"), "milk");
    expect(screen.getByRole("tab", { name: "Recent" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: /Semi-skimmed milk/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Wholemeal bread/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "My foods" }));
    expect(
      await screen.findByText("No foods here match your search. Try the Search tab."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByLabelText("Search foods")).toHaveValue("");
    expect(screen.getByLabelText("Search foods")).toHaveFocus();
    expect(screen.getByRole("button", { name: /Wholemeal bread, thick sliced/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument();
  });

  it("opens a food in a sheet with the kcal on its action, and Close returns focus to its row", async () => {
    addRoutes();
    const { user } = renderApp(ADD_LUNCH);

    await user.type(await screen.findByLabelText("Search foods"), "brennans");
    const row = await screen.findByRole("button", { name: /Wholemeal bread, sliced pan/ });
    await user.click(row);
    const sheet = screen.getByRole("dialog", { name: "Wholemeal bread, sliced pan" });
    expect(within(sheet).getByRole("button", { name: "Add to lunch · 96 kcal" })).toBeEnabled();

    await user.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(row).toHaveFocus());
  });

  it("quick adds from the add page", async () => {
    const fetch = addRoutes({ "POST /api/diary/quick-add": writeResult(DAY, uid("op-quick")) });
    const { user, router } = renderApp(ADD_LUNCH);

    await user.click(await screen.findByRole("button", { name: "Quick add" }));
    const form = screen.getByRole("form", { name: "Quick add" });
    await user.type(within(form).getByLabelText("Label"), "Sandwich");
    await user.type(within(form).getByLabelText("Energy"), "420.5");
    expect(within(form).getByLabelText("Energy")).toBeValid();
    await user.click(screen.getByRole("button", { name: "Quick add to lunch" }));

    await waitFor(() => expect(router.state.location.pathname).toBe(`/diary/${TODAY}`));
    expect(fetch.find("POST", "/api/diary/quick-add")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      date: TODAY,
      meal: "lunch",
      label: "Sandwich",
      energy_kcal: 420.5,
    });
  });

  it("links to Create a food with the date and meal to come back to", async () => {
    addRoutes();
    renderApp(ADD_LUNCH);

    expect(await screen.findByRole("link", { name: "Create a food" })).toHaveAttribute(
      "href",
      `/foods/new?date=${TODAY}&meal=lunch`,
    );
  });

  it("explains a quantity the server cannot convert", async () => {
    addRoutes({ "POST /api/diary/log-foods": json({ error: "no_conversion" }, 400) });
    const { user } = renderApp(ADD_LUNCH);

    await user.type(await screen.findByLabelText("Search foods"), "brennans");
    await user.click(await screen.findByRole("button", { name: /Wholemeal bread, sliced pan/ }));
    await user.click(screen.getByRole("button", { name: /^Add to lunch/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This food has no serving or density for that unit.",
    );
  });

  describe("often eaten with", () => {
    const PAIRINGS = {
      slots: 8,
      foods: [
        { food: MILK, last_quantity: { millilitres: 200 }, times_paired: 6 },
        { food: THICK, last_quantity: { serving_id: uid("s-thick"), count: 2 }, times_paired: 3 },
      ],
    };

    async function openBread(user: ReturnType<typeof renderApp>["user"]) {
      await user.type(await screen.findByLabelText("Search foods"), "brennans");
      await user.click(await screen.findByRole("button", { name: /Wholemeal bread, sliced pan/ }));
      return screen.getByRole("dialog");
    }

    it("lists the foods often eaten with this one, with the usual amount and how often", async () => {
      const fetch = addRoutes({ "GET /api/foods/pairings": json(PAIRINGS) });
      const { user } = renderApp(ADD_LUNCH);
      const card = await openBread(user);

      const section = await within(card).findByRole("region", {
        name: "Often eaten with this",
      });
      expect(fetch.find("GET", "/api/foods/pairings")[0]?.url).toBe(
        `/api/foods/pairings?food_id=${uid("food-bread")}&date=${TODAY}&meal=lunch`,
      );
      expect(within(section).getByText("200 ml · 6 of your last 8 times")).toBeInTheDocument();
      expect(within(section).getByText("94 kcal")).toBeInTheDocument();
      // 2 slices of 50 g at 240 kcal per 100 g.
      expect(within(section).getByText("2 × 1 slice (50 g) · 3 of your last 8 times")).toBeInTheDocument();
      expect(within(section).getByText("240 kcal")).toBeInTheDocument();
      expect(within(section).getByText("Tick to add with the usual amount.")).toBeInTheDocument();
      expect(within(card).getByRole("button", { name: "Add to lunch · 96 kcal" })).toBeInTheDocument();
    });

    it("adds the ticked foods in the same request as the food, so one undo covers them", async () => {
      const fetch = addRoutes({ "GET /api/foods/pairings": json(PAIRINGS) });
      const { user, router } = renderApp(ADD_LUNCH);
      const card = await openBread(user);

      await user.click(await within(card).findByRole("checkbox", { name: /Semi-skimmed milk/ }));
      expect(within(card).getByRole("checkbox", { name: /Semi-skimmed milk/ })).toBeChecked();
      await user.click(within(card).getByRole("button", { name: "Add 2 foods to lunch · 190 kcal" }));

      await waitFor(() => expect(router.state.location.pathname).toBe(`/diary/${TODAY}`));
      expect(await screen.findByText("Added 2 foods to lunch.")).toBeInTheDocument();
      expect(fetch.find("POST", "/api/diary/log-foods")).toHaveLength(1);
      expect(fetch.find("POST", "/api/diary/log-foods")[0]?.body).toEqual({
        idempotency_key: expect.any(String),
        date: TODAY,
        meal: "lunch",
        items: [
          { food_id: uid("food-bread"), food_revision: "fp-bread-7", serving_id: uid("s-slice"), count: 1 },
          { food_id: uid("food-milk"), food_revision: "fp-milk", millilitres: 200 },
        ],
      });
    });

    it("unticking a food takes it out again", async () => {
      addRoutes({ "GET /api/foods/pairings": json(PAIRINGS) });
      const { user } = renderApp(ADD_LUNCH);
      const card = await openBread(user);
      const milk = await within(card).findByRole("checkbox", { name: /Semi-skimmed milk/ });
      await user.click(milk);
      await user.click(milk);
      expect(milk).not.toBeChecked();
      expect(within(card).getByRole("button", { name: "Add to lunch · 96 kcal" })).toBeInTheDocument();
    });

    it("shows no section when nothing pairs, or when the pairings fail to load", async () => {
      for (const reply of [
        json({ slots: 1, foods: [] }),
        json({ error: "internal", message: "Something went wrong." }, 500),
      ]) {
        const fetch = addRoutes({ "GET /api/foods/pairings": reply });
        const { user, unmount } = renderApp(ADD_LUNCH);
        const card = await openBread(user);
        await waitFor(() => expect(fetch.find("GET", "/api/foods/pairings")).toHaveLength(1));
        await waitFor(() =>
          expect(within(card).queryByRole("region", { name: /Often eaten with/ })).toBeNull(),
        );
        expect(within(card).queryByRole("alert")).toBeNull();
        expect(within(card).getByRole("button", { name: "Add to lunch · 96 kcal" })).toBeEnabled();
        unmount();
      }
    });
  });
});
