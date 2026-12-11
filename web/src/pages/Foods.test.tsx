import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ACCOUNT, food, TODAY, uid } from "../test/diary.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";

const MINE = food({ food_id: uid("mine-1"), name: "Granny's brown bread", brand: null, source: "custom" });

describe("my foods", () => {
  it("lists the user's own foods with energy per 100 g", async () => {
    mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/foods/mine": json({ foods: [MINE] }) });
    renderApp("/foods");

    expect(await screen.findByText("Granny's brown bread")).toBeInTheDocument();
    expect(screen.getByText("Your food · 100 g")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Create a food" })).toHaveAttribute("href", "/foods/new");
  });
});

describe("create a food", () => {
  it("sends label values per serving, shows the warnings, and returns to Add food", async () => {
    const fetch = mockFetch({
      "GET /api/account": json(ACCOUNT),
      "POST /api/foods": json({
        operation_id: uid("op-food"),
        food: MINE,
        warnings: [{ code: "sugars_above_carbohydrate", nutrient: "sugars_g", value: 12, limit: 10 }],
      }),
      "GET /api/foods/mine": json({ foods: [MINE] }),
      "GET /api/foods/pairings": json({ slots: 0, foods: [] }),
    });
    const { user, router } = renderApp(`/foods/new?date=${TODAY}&meal=lunch`);

    await user.type(await screen.findByLabelText("Name *"), "Granny's brown bread");
    await user.click(screen.getByLabelText("Serving"));
    expect(screen.getByRole("button", { name: "Create food" })).toBeDisabled();
    await user.type(screen.getByLabelText("Serving name *"), "1 slice");
    await user.type(screen.getByLabelText("Serving size, g *"), "45");
    await user.type(screen.getByLabelText("Energy, kcal *"), "110");
    await user.type(screen.getByLabelText("Carbs, g"), "10");
    await user.type(screen.getByLabelText("Sugars, g"), "12");
    await user.click(screen.getByRole("button", { name: "Create food" }));

    expect(await screen.findByRole("heading", { name: "Food created" })).toBeInTheDocument();
    expect(screen.getByText(/Sugars are higher than carbohydrate/)).toBeInTheDocument();
    expect(fetch.find("POST", "/api/foods")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      name: "Granny's brown bread",
      values_per: "serving",
      serving: { label: "1 slice", grams: 45 },
      nutrients: { energy_kcal: 110, carbohydrate_g: 10, sugars_g: 12 },
    });

    await user.click(screen.getByRole("button", { name: "Add it to lunch" }));
    expect(router.state.location.pathname).toBe(`/diary/${TODAY}/add`);
    expect(router.state.location.search).toEqual({ meal: "lunch", tab: "mine", food: uid("mine-1") });
  });

  it("adds a serving to a per-100 ml food as an extra serving", async () => {
    const fetch = mockFetch({
      "GET /api/account": json(ACCOUNT),
      "POST /api/foods": json({ operation_id: uid("op-food"), food: MINE, warnings: [] }),
    });
    const { user } = renderApp("/foods/new");

    await user.type(await screen.findByLabelText("Name *"), "Oat drink");
    await user.click(screen.getByLabelText("100 ml"));
    await user.type(screen.getByLabelText("Serving name"), "1 glass");
    await user.type(screen.getByLabelText("Serving size, ml"), "250");
    await user.type(screen.getByLabelText("Energy, kcal *"), "46");
    await user.click(screen.getByRole("button", { name: "Create food" }));

    await screen.findByRole("heading", { name: "Food created" });
    expect(fetch.find("POST", "/api/foods")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      name: "Oat drink",
      values_per: "100ml",
      nutrients: { energy_kcal: 46 },
      servings: [{ label: "1 glass", ml: 250 }],
    });
  });

  it("resends the submitted food on retry, even when the form changed meanwhile", async () => {
    let attempts = 0;
    let firstFailed = () => {};
    const failed = new Promise<void>((resolve) => {
      firstFailed = resolve;
    });
    const fetch = mockFetch({
      "GET /api/account": json(ACCOUNT),
      "POST /api/foods": () => {
        attempts++;
        if (attempts === 1) {
          firstFailed();
          throw new TypeError("Failed to fetch");
        }
        return json({ operation_id: uid("op-food"), food: MINE, warnings: [] });
      },
    });
    const { user } = renderApp("/foods/new");

    await user.type(await screen.findByLabelText("Name *"), "Soda bread");
    await user.type(screen.getByLabelText("Energy, kcal *"), "250");
    await user.click(screen.getByRole("button", { name: "Create food" }));
    await failed;
    await user.type(screen.getByLabelText("Name *"), " changed");

    await screen.findByRole("heading", { name: "Food created" }, { timeout: 4000 });
    const [first, second] = fetch.find("POST", "/api/foods");
    expect(second?.body).toEqual(first?.body);
    expect(first?.body).toMatchObject({ name: "Soda bread" });
  });
});
