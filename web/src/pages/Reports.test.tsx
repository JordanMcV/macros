import { addDays, NUTRIENT_KEYS } from "@macros/shared";
import { screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DayAdherence, Report, ReportDay } from "../api/diary-contract.ts";
import { ACCOUNT, GOAL, NOW, TODAY } from "../test/diary.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";
import { type ChartBar, dailyBars, segmentsOf, weeklyBars } from "./Reports.tsx";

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
    expect(summary).toHaveTextContent("Daily average2,032kcal of 2,200");
    expect(summary).toHaveTextContent("At or under goal3of 5 days");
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
    expect(screen.getByText("Goal 2,200 kcal")).toBeInTheDocument();
  });

  it("names each day's bar with its energy, its distance from the goal, and its state", async () => {
    mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(REPORT) });
    renderApp("/reports");

    await screen.findByRole("region", { name: "Period summary" });
    const names = screen
      .getAllByRole("button", { pressed: false })
      .map((button) => button.getAttribute("aria-label") ?? "");
    expect(names.map((name) => name.split(", P ")[0])).toEqual([
      "Tue 20 Oct: 2,140 kcal, 60 under goal",
      "Wed 21 Oct: 2,310 kcal, 110 over goal",
      "Thu 22 Oct: 1,980 kcal, 220 under goal",
      "Fri 23 Oct: Not logged",
      "Sat 24 Oct: at least 1,900 kcal, Some energy unknown",
      "Sun 25 Oct: 2,260 kcal, 60 over goal",
      "Today, so far: 1,450 kcal, Day in progress",
    ]);
    const over = document.querySelectorAll(".ebars__value--over");
    expect([...over].map((label) => label.textContent)).toEqual(["2,310", "2,260"]);
    expect(document.querySelector(".ebars__axis--now")).toHaveTextContent("Today");
    expect(document.querySelectorAll(".ebar--empty")).toHaveLength(1);
    expect(document.querySelectorAll(".ebar__cap")).toHaveLength(1);
    expect(document.querySelector(".ebar--partial")).not.toBeNull();
  });

  it("opens a bar's details on a tap, dims the other bars, and closes on a second tap or Escape", async () => {
    mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(REPORT) });
    const { user } = renderApp("/reports");

    const bar = await screen.findByRole("button", { name: /^Wed 21 Oct/ });
    await user.click(bar);
    expect(bar).toHaveAttribute("aria-pressed", "true");
    const tip = document.querySelector(".ebars__tip");
    expect(tip).toHaveTextContent("Wed 21 Oct2,310 kcal110 over goal");
    expect(document.querySelectorAll(".ebars__col--dim")).toHaveLength(6);

    await user.click(bar);
    expect(document.querySelector(".ebars__tip")).toBeNull();
    expect(document.querySelectorAll(".ebars__col--dim")).toHaveLength(0);

    await user.click(bar);
    await user.keyboard("{Escape}");
    expect(document.querySelector(".ebars__tip")).toBeNull();
  });

  it("shows the macro split with at-least averages and what the split leaves out", async () => {
    mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(REPORT) });
    renderApp("/reports");

    const split = await screen.findByRole("region", { name: "Macro split, share of energy" });
    expect(within(split).getByRole("img")).toHaveAccessibleName(
      "Protein 24 percent, Carbs 46 percent, Fat 30 percent",
    );
    const items = [...split.querySelectorAll(".macro-split__item")].map((item) => item.textContent);
    expect(items).toEqual([
      "Proteinat least 121 gof 160 g · 24%",
      "Carbs233 gof 220 g · 46%",
      "Fat68 gof 70 g · 30%",
    ]);
    expect(
      screen.getByText(
        "Protein is unknown for some entries on 2 days. The split leaves out 3 entries with unknown protein.",
      ),
    ).toBeInTheDocument();
  });

  it("offers 7, 30 and 90 days, and falls back to 7 for any other value", async () => {
    mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(REPORT) });
    renderApp("/reports?days=14");

    expect(await screen.findByRole("radio", { name: "7 days" })).toBeChecked();
    expect(screen.getAllByRole("radio").map((radio) => radio.getAttribute("value"))).toEqual([
      "7",
      "30",
      "90",
    ]);
  });

  it("asks for 30 days and labels every seventh day back from today", async () => {
    const MONTH: Report = { ...QUARTER, from: addDays(TODAY, -29), days: QUARTER.days.slice(60) };
    const fetch = mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(MONTH) });
    renderApp("/reports?days=30");

    expect(await screen.findByRole("radio", { name: "30 days" })).toBeChecked();
    expect(fetch.calls.map((call) => call.url)).toContain(
      `/api/reports?from=${addDays(TODAY, -29)}&to=${TODAY}`,
    );
    await screen.findByRole("region", { name: "Period summary" });
    expect(document.querySelectorAll(".ebars__col")).toHaveLength(30);
    expect(
      [...document.querySelectorAll(".ebars__axis")].map((axis) => axis.textContent).filter(Boolean),
    ).toEqual(["28 Sept", "5 Oct", "12 Oct", "19 Oct", "26 Oct"]);
  });

  it("switches to 90 days and shows one bar per 7-day group, counted back from today", async () => {
    const fetch = mockFetch({ "GET /api/account": json(ACCOUNT), "GET /api/reports": json(QUARTER) });
    const { user, router } = renderApp("/reports");

    await user.click(await screen.findByRole("radio", { name: "90 days" }));

    expect(router.state.location.search).toEqual({ days: "90" });
    expect(await screen.findByText("Wed 29 Jul to Mon 26 Oct 2026")).toBeInTheDocument();
    expect(fetch.calls.map((call) => call.url)).toContain(
      `/api/reports?from=${addDays(TODAY, -89)}&to=${TODAY}`,
    );
    await screen.findByText("Weekly averages");
    expect(document.querySelectorAll(".ebars__col")).toHaveLength(13);
    expect(
      [...document.querySelectorAll(".ebars__axis")].map((axis) => axis.textContent).filter(Boolean),
    ).toEqual(["Aug", "Sept", "Oct"]);
    expect(
      screen.getByRole("button", { name: /^20 – 26 Oct: 2,133 kcal a day, 67 under goal/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^29 Jul – 3 Aug: 1,900 kcal a day, No goal/ }),
    ).toBeInTheDocument();
    expect(screen.getByText("Goal 2,200 kcal from 8 Aug")).toBeInTheDocument();
  });
});

describe("energy chart arithmetic", () => {
  const bar = (macros: ChartBar["macros"]): ChartBar => ({
    key: "k",
    label: "",
    axis: "",
    now: false,
    logged: true,
    energy: 2000,
    atLeast: false,
    partial: false,
    over: false,
    hasGoal: true,
    difference: -200,
    macros,
    unit: "kcal",
  });

  it("stacks fat, carbs and protein from the top by their share of energy at 9, 4 and 4 kcal per gram", () => {
    const segments = segmentsOf(bar({ protein_g: 100, carbohydrate_g: 200, fat_g: 400 / 9 }));
    expect(segments.map((segment) => segment.key)).toEqual(["fat", "carbs", "protein"]);
    expect(segments.map((segment) => Math.round(segment.share * 100))).toEqual([25, 50, 25]);
  });

  it("draws one plain segment when no macro is known", () => {
    expect(segmentsOf(bar({ protein_g: null, carbohydrate_g: null, fat_g: null }))).toEqual([
      { key: "plain", share: 1 },
    ]);
  });

  it("leaves today out of its group's average until its diary is complete", () => {
    const days = QUARTER.days.slice(-7);
    const [week] = weeklyBars(days, TODAY);
    expect(week?.energy).toBeCloseTo(12800 / 6);
    const completed = days.map((day) => (day.date === TODAY ? { ...day, completed: true } : day));
    expect(weeklyBars(completed, TODAY)[0]?.energy).toBeCloseTo(14250 / 7);
  });

  it("compares a day with its goal plus exercise", () => {
    const day = {
      ...reportDay(TODAY, 2100, "within"),
      goal: { ...GOAL_VALUES, energy_kcal: 2000 },
      exercise_kcal: 500,
    };
    expect(dailyBars([day], TODAY, 7)[0]?.difference).toBe(-400);
    expect(weeklyBars([day], TODAY)[0]).toMatchObject({ difference: -400, over: false });
  });

  it("counts a day with every energy value unknown in the weekly average, as a minimum", () => {
    const known = {
      ...reportDay(addDays(TODAY, -1), 3000, "over"),
      goal: { ...GOAL_VALUES, energy_kcal: 2000 },
    };
    const unknown: ReportDay = {
      ...known,
      date: addDays(TODAY, -2),
      adherence: "indeterminate",
      totals: {
        ...known.totals,
        nutrients: { ...known.totals.nutrients, energy_kcal: { kind: "unknown", unknown_entries: 3 } },
      } as ReportDay["totals"],
    };
    const [week] = weeklyBars([unknown, known], TODAY);
    expect(week).toMatchObject({ energy: 1500, atLeast: true, difference: -500, over: null });
  });

  it("compares a group only over its days with a goal", () => {
    const before = { ...reportDay(addDays(TODAY, -2), 4000, "no_goal"), goal: null };
    const after = {
      ...reportDay(addDays(TODAY, -1), 1800, "within"),
      goal: { ...GOAL_VALUES, energy_kcal: 2000 },
    };
    const [week] = weeklyBars([before, after], TODAY);
    expect(week).toMatchObject({ energy: 2900, hasGoal: true, difference: -200, over: false });
  });

  it("marks a group with unknown energy as a minimum, and over only when the minimum passes the goal", () => {
    const days = QUARTER.days.slice(-7).map((day, index) =>
      index === 0
        ? {
            ...day,
            totals: {
              ...day.totals,
              nutrients: {
                ...day.totals.nutrients,
                energy_kcal: { kind: "at_least" as const, value: 2000, unknown_entries: 1 },
              },
            },
          }
        : day,
    );
    const [week] = weeklyBars(days, TODAY);
    expect(week?.atLeast).toBe(true);
    expect(week?.over).toBeNull();
  });
});
