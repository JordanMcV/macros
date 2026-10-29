import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ACCOUNT, GOAL, GOALS, TODAY } from "../test/diary.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";

const OLDER = {
  effective_from: "2026-09-01",
  energy_kcal: 2400,
  protein_g: 150,
  carbohydrate_g: 260,
  fat_g: null,
};

function goalRoutes(overrides = {}) {
  return mockFetch({
    "GET /api/account": json(ACCOUNT),
    "GET /api/goals": json({ ...GOALS, history: [GOAL, OLDER] }),
    ...overrides,
  });
}

describe("goals page", () => {
  it("shows the current goal and the history, with no target for an empty macro", async () => {
    goalRoutes();
    renderApp("/goals");

    expect(
      await screen.findByText("2,200 kcal · P 160 g · C 220 g · F 70 g, from Thu 1 Oct 2026"),
    ).toBeInTheDocument();
    const history = screen.getByRole("region", { name: "History" });
    expect(within(history).getByText("From Tue 1 Sept 2026")).toBeInTheDocument();
    expect(within(history).getByText("2,400 kcal · P 150 g · C 260 g")).toBeInTheDocument();
    expect(screen.getByLabelText("Starts on")).toHaveValue(TODAY);
  });

  it("saves a goal from today without a warning, and keeps the message after the form reloads", async () => {
    const saved = {
      effective_from: TODAY,
      energy_kcal: 2100,
      protein_g: 160,
      carbohydrate_g: 220,
      fat_g: null,
    };
    const fetch = goalRoutes({
      "POST /api/goals": json({ today: TODAY, current: saved, history: [saved, GOAL, OLDER] }),
    });
    const { user } = renderApp("/goals");

    const energy = await screen.findByLabelText("Energy, kcal *");
    await user.clear(energy);
    await user.type(energy, "2100");
    await user.clear(screen.getByLabelText("Fat, g"));
    expect(screen.queryByText(/before today/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save goal" }));

    const message = await screen.findByText("Goal saved, from Mon 26 Oct 2026.");
    expect(message).toHaveFocus();
    expect(screen.getByText("2,100 kcal · P 160 g · C 220 g, from Mon 26 Oct 2026")).toBeInTheDocument();
    expect(fetch.find("POST", "/api/goals")[0]?.body).toEqual({
      idempotency_key: expect.any(String),
      effective_from: TODAY,
      energy_kcal: 2100,
      protein_g: 160,
      carbohydrate_g: 220,
      fat_g: null,
    });
  });

  it("warns how many logged days a backdated goal restates before it saves", async () => {
    const fetch = goalRoutes({
      "GET /api/goals/impact": json({ effective_from: "2026-10-10", logged_days: 12 }),
      "POST /api/goals": json({
        ...GOALS,
        history: [GOAL, { ...GOAL, effective_from: "2026-10-10" }, OLDER].sort((a, b) =>
          b.effective_from.localeCompare(a.effective_from),
        ),
      }),
    });
    const { user } = renderApp("/goals");

    const start = await screen.findByLabelText("Starts on");
    await user.clear(start);
    await user.type(start, "2026-10-10");

    expect(
      await screen.findByText(
        "This goal starts on Sat 10 Oct 2026, before today. Saving it changes remaining values and reports from that day on, for 12 logged days.",
      ),
    ).toBeInTheDocument();
    expect(fetch.find("GET", "/api/goals/impact")[0]?.url).toBe(
      "/api/goals/impact?effective_from=2026-10-10",
    );
    await user.click(screen.getByRole("button", { name: "Save and restate past days" }));
    await screen.findByText("Goal saved, from Sat 10 Oct 2026.");
    expect(fetch.find("POST", "/api/goals")[0]?.body).toMatchObject({ effective_from: "2026-10-10" });
  });

  it("does not save without an energy goal", async () => {
    goalRoutes({ "GET /api/goals": json({ today: TODAY, current: null, history: [] }) });
    renderApp("/goals");

    expect(await screen.findByText("No goal yet.")).toBeInTheDocument();
    expect(
      screen.getByText("No goals yet. Reports show no target before the first goal."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save goal" })).toBeDisabled();
  });
});
