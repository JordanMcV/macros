import { addDays, NUTRIENT_KEYS } from "@macros/shared";
import { screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DayAdherence, Report, ReportDay } from "../api/diary-contract.ts";
import { ACCOUNT, GOAL, NOW, TODAY } from "../test/diary.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";

const GOAL_VALUES = { energy_kcal: 2200, protein_g: 160, carbohydrate_g: 220, fat_g: 70 };

function reportDay(
  date: string,
  energy: number | null,
  adherence: DayAdherence,
  completed = true,
): ReportDay {
  const logged = adherence !== "not_logged";
  return {
    date,
    logged,
    completed: logged && completed,
    exercise_kcal: 0,
    goal: GOAL_VALUES,
    adherence,
    totals: {
      entries: logged ? 4 : 0,
      nutrients: Object.fromEntries(
        NUTRIENT_KEYS.map((key) => [
          key,
          key === "energy_kcal" && energy === null && logged
            ? { kind: "at_least", value: 1900, unknown_entries: 1 }
            : { kind: "complete", value: key === "energy_kcal" ? (energy ?? 0) : 0 },
        ]),
      ),
    } as ReportDay["totals"],
  };
}

const FROM = addDays(TODAY, -6);

const REPORT: Report = {
  from: FROM,
  to: TODAY,
  time_zone: "Europe/Dublin",
  goal: GOAL,
  days: [
    reportDay(addDays(TODAY, -6), 2140, "within"),
    reportDay(addDays(TODAY, -5), 2310, "over"),
    reportDay(addDays(TODAY, -4), 1980, "within"),
    reportDay(addDays(TODAY, -3), null, "not_logged"),
    reportDay(addDays(TODAY, -2), null, "indeterminate"),
    reportDay(addDays(TODAY, -1), 2260, "over"),
    reportDay(TODAY, 1450, "within", false),
  ],
  stats: {
    days: 7,
    logged_days: 6,
    completed_days: 5,
    averages: Object.fromEntries(
      NUTRIENT_KEYS.map((key) => [
        key,
        {
          value:
            key === "energy_kcal" ? 2032 : key === "protein_g" ? 121 : key === "carbohydrate_g" ? 233 : 68,
          days_with_unknown: key === "protein_g" ? 2 : 0,
        },
      ]),
    ) as Report["stats"]["averages"],
    adherence: {
      days_with_goal: 6,
      days_within_goal: 3,
      days_over_goal: 2,
      days_indeterminate: 1,
      percent: 60,
    },
    macro_split: {
      complete: false,
      unknown_entries: { protein_g: 3, carbohydrate_g: 0, fat_g: 0 },
      shares: {
        protein_g: { kcal: 484, percent: 24 },
        carbohydrate_g: { kcal: 932, percent: 46 },
        fat_g: { kcal: 612, percent: 30 },
      },
    },
  },
};

describe("reports", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("summarises 7 days ending today, with indeterminate days counted apart", async () => {
    const fetch = mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(REPORT) });
    renderApp("/reports");

    const summary = await screen.findByRole("region", { name: "Period summary" });
    expect(fetch.find("GET", "/api/reports")[0]?.url).toBe(`/api/reports?from=${FROM}&to=${TODAY}`);
    expect(screen.getByText("Tue 20 Oct to Mon 26 Oct 2026")).toBeInTheDocument();
    expect(within(summary).getByText("2,032")).toBeInTheDocument();
    expect(within(summary).getByText("3 of 5")).toBeInTheDocument();
    expect(summary).toHaveTextContent("6 logged");
    expect(summary).toHaveTextContent("5 completed");
    expect(summary).toHaveTextContent("1 not logged");
    expect(summary).toHaveTextContent("1 with unknown energy");
    expect(screen.getByRole("radio", { name: "7 days" })).toBeChecked();
  });

  it("lists each day's energy, goal, and status in words under the chart", async () => {
    mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(REPORT) });
    renderApp("/reports");

    const table = await screen.findByRole("table", { name: "Daily energy" });
    const rows = within(table)
      .getAllByRole("row")
      .map((row) => row.textContent);
    expect(rows).toEqual([
      "DayEnergyGoalStatus",
      "Tue 20 Oct2,1402,200at or under goal, complete",
      "Wed 21 Oct2,3102,200over goal, complete",
      "Thu 22 Oct1,9802,200at or under goal, complete",
      "Fri 23 Oct–2,200not logged",
      "Sat 24 Octat least 1,9002,200some energy unknown, complete",
      "Sun 25 Oct2,2602,200over goal, complete",
      "Mon 26 Oct1,4502,200so far",
    ]);
    expect(screen.getByText("Goal 2,200")).toBeInTheDocument();
  });

  it("shows the macro split with at-least averages and what the split leaves out", async () => {
    mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(REPORT) });
    renderApp("/reports");

    const split = await screen.findByRole("region", { name: "Macro split, share of energy" });
    expect(within(split).getByRole("img")).toHaveAccessibleName(
      "Protein 24 percent, Carbs 46 percent, Fat 30 percent",
    );
    expect(within(split).getByRole("row", { name: /Protein/ })).toHaveTextContent(
      "Proteinat least 121 g160 g24%",
    );
    expect(within(split).getByRole("row", { name: /Carbs/ })).toHaveTextContent("Carbs233 g220 g46%");
    expect(
      screen.getByText(
        "Averages use the 6 logged days. Protein is unknown for some entries on 2 days, so the protein average is a minimum. The split leaves out 3 entries with unknown protein.",
      ),
    ).toBeInTheDocument();
  });

  it("switches to 30 days", async () => {
    const fetch = mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(REPORT) });
    const { user, router } = renderApp("/reports");

    await user.click(await screen.findByRole("radio", { name: "30 days" }));

    expect(router.state.location.search).toEqual({ days: "30" });
    expect(await screen.findByText("Sun 27 Sept to Mon 26 Oct 2026")).toBeInTheDocument();
    expect(fetch.calls.map((call) => call.url)).toContain(
      `/api/reports?from=${addDays(TODAY, -29)}&to=${TODAY}`,
    );
  });
});
