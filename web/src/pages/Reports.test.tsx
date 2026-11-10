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

// 90 days: no goal for the first 10, then within or over, with some days not logged.
const QUARTER: Report = {
  ...REPORT,
  from: addDays(TODAY, -89),
  days: Array.from({ length: 90 }, (_, index) => {
    const date = addDays(TODAY, index - 89);
    if (index < 10) return { ...reportDay(date, 1900, "no_goal"), goal: null };
    if (index === 89) return reportDay(date, 1450, "within", false);
    if (index % 9 === 0) return reportDay(date, null, "not_logged");
    return reportDay(date, index % 3 === 1 ? 2400 : 2000, index % 3 === 1 ? "over" : "within");
  }),
  stats: { ...REPORT.stats, days: 90 },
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
    expect(summary).toHaveTextContent("Average energy2,032 kcal");
    expect(summary).toHaveTextContent("At or under goal3 of 5");
    expect(summary).not.toHaveTextContent("≥");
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
        "Protein is unknown for some entries on 2 days. The split leaves out 3 entries with unknown protein.",
      ),
    ).toBeInTheDocument();
  });

  it("offers 7 and 90 days only", async () => {
    mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(REPORT) });
    renderApp("/reports?days=30");

    expect(await screen.findByRole("radio", { name: "7 days" })).toBeChecked();
    expect(screen.getAllByRole("radio").map((radio) => radio.getAttribute("value"))).toEqual(["7", "90"]);
  });

  it("switches to 90 days and shows one square per day in Monday-first weeks", async () => {
    const fetch = mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(QUARTER) });
    const { user, router } = renderApp("/reports");

    await user.click(await screen.findByRole("radio", { name: "90 days" }));

    expect(router.state.location.search).toEqual({ days: "90" });
    expect(await screen.findByText("Wed 29 Jul to Mon 26 Oct 2026")).toBeInTheDocument();
    expect(fetch.calls.map((call) => call.url)).toContain(
      `/api/reports?from=${addDays(TODAY, -89)}&to=${TODAY}`,
    );
    const grid = await screen.findByRole("img", { name: /^Daily energy for 90 days, one square per day/ });
    const days = grid.querySelectorAll(".heatmap__day:not(.heatmap__day--pad)");
    expect(days).toHaveLength(90);
    // Wed 29 Jul starts the period, so Mon 27 and Tue 28 Jul pad the first week.
    expect(grid.querySelectorAll(".heatmap__day--pad")).toHaveLength(2);
    expect(grid.querySelectorAll(".heatmap__week")).toHaveLength(14);
    expect(
      [...grid.querySelectorAll(".heatmap__month")].map((month) => month.textContent).filter(Boolean),
    ).toEqual(["Aug", "Sept", "Oct"]);
    expect(days[0]).toHaveClass("heatmap__day--neutral");
    expect(days[10]).toHaveAttribute("title", "Sat 8 Aug: over goal");
    expect(days[89]).toHaveClass("heatmap__day--today");
    expect(screen.getByText("Goal 2,200 kcal from 8 Aug")).toBeInTheDocument();
    expect(screen.getByText("Over goal")).not.toBeVisible();
  });

  it("shows the grid legend behind the info button, and closes it with Escape", async () => {
    mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(QUARTER) });
    const { user } = renderApp("/reports?days=90");

    const toggle = await screen.findByRole("button", { name: "What the colours mean" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      within(screen.getByRole("list"))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "At or under goal",
      "Over goal",
      "Not logged",
      "Some energy unknown",
      "No goal set",
      "Today, not complete",
    ]);

    await user.keyboard("{Escape}");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });
});
