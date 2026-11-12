import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type CSSProperties, useEffect, useState } from "react";
import type { Report, ReportDay } from "../api/diary-contract.ts";
import { AppShell } from "../components/AppShell.tsx";
import { ErrorMessage, Loading } from "../components/ui.tsx";
import {
  addDays,
  formatDay,
  formatKcal,
  formatNutrient,
  formatShortDay,
  formatWeekday,
  MACROS,
  NUTRIENT_LABEL,
  todayIn,
} from "../lib/diary.ts";
import { describeError } from "../lib/errors.ts";
import { queries } from "../lib/queries.ts";
import { usePageTitle } from "../lib/title.ts";

export const PERIODS = [7, 30, 90] as const;
export type Period = (typeof PERIODS)[number];

type Macro = (typeof MACROS)[number];

const MACRO_NAME = { protein_g: "protein", carbohydrate_g: "carbs", fat_g: "fat" } as const;
const KCAL_PER_GRAM = { protein_g: 4, carbohydrate_g: 4, fat_g: 9 } as const;
const MACRO_SHORT = { protein_g: "P", carbohydrate_g: "C", fat_g: "F" } as const;

type DayKind = "within" | "over" | "empty" | "unknown" | "neutral" | "today";

// The status of a day in words, for the table of daily values.
function dayStatus(day: ReportDay, today: string): { kind: DayKind; text: string } {
  if (!day.logged) return { kind: "empty", text: "not logged" };
  if (day.date === today && !day.completed) return { kind: "today", text: "so far" };
  switch (day.adherence) {
    case "over":
      return { kind: "over", text: "over goal" };
    case "within":
      return { kind: "within", text: "at or under goal" };
    case "indeterminate":
      return { kind: "unknown", text: "some energy unknown" };
    default:
      return { kind: "neutral", text: "no goal" };
  }
}

const utc = (date: string) => new Date(`${date}T00:00:00Z`);
const monthFormat = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });
const dayMonthFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const dayMonth = (date: string) => dayMonthFormat.format(utc(date));

// The goal of the last day, and the day it started when it changed or began within the period.
function currentGoal(days: ReportDay[]) {
  const goals = days.map((day) => day.goal?.energy_kcal ?? null);
  const latest = goals.at(-1) ?? null;
  if (latest === null) return null;
  let since = goals.length - 1;
  while (since > 0 && goals[since - 1] === latest) since--;
  return { value: latest, since: since === 0 ? null : days[since]?.date };
}

// One bar of the energy chart: a day, or for 90 days the average of a 7-day group.
export interface ChartBar {
  key: string;
  label: string;
  axis: string;
  now: boolean;
  logged: boolean;
  // kcal, a minimum when atLeast. Null when nothing is logged or every entry lacks energy.
  energy: number | null;
  atLeast: boolean;
  // Today before the diary is complete.
  partial: boolean;
  // Against the goal plus exercise: null without a goal, or when unknown energy leaves it open.
  over: boolean | null;
  hasGoal: boolean;
  // Energy minus the goal plus exercise, over the days that have a goal. A minimum when atLeast.
  difference: number | null;
  macros: Record<Macro, number | null>;
  unit: string;
}

const energyOf = (day: ReportDay) => {
  const total = day.totals.nutrients.energy_kcal;
  return total.kind === "unknown" ? null : total.value;
};

const gramsOf = (day: ReportDay, key: Macro) => {
  const total = day.totals.nutrients[key];
  return total.kind === "unknown" ? null : total.value;
};

export function dailyBars(days: ReportDay[], today: string, period: 7 | 30): ChartBar[] {
  return days.map((day, index) => {
    const energy = day.logged ? energyOf(day) : null;
    const atLeast = day.logged && day.totals.nutrients.energy_kcal.kind !== "complete";
    return {
      key: day.date,
      label: day.date === today && !day.completed ? "Today, so far" : formatShortDay(day.date),
      axis:
        period === 7
          ? day.date === today
            ? "Today"
            : formatWeekday(day.date)
          : (days.length - 1 - index) % 7 === 0
            ? dayMonth(day.date)
            : "",
      now: day.date === today,
      logged: day.logged,
      energy,
      atLeast,
      partial: day.date === today && !day.completed,
      over: day.adherence === "over" ? true : day.adherence === "within" ? false : null,
      hasGoal: day.goal?.energy_kcal != null,
      difference:
        energy === null || day.goal?.energy_kcal == null
          ? null
          : energy - (day.goal.energy_kcal + day.exercise_kcal),
      macros: Object.fromEntries(MACROS.map((key) => [key, day.logged ? gramsOf(day, key) : null])) as Record<
        Macro,
        number | null
      >,
      unit: "kcal",
    };
  });
}

// The average over every day of the pool, counting an unknown value as 0, so a pool with unknown
// values gives a minimum. Null when no value is known.
const lowerMean = (values: (number | null)[]) => {
  const known = values.filter((value): value is number => value !== null);
  return known.length ? known.reduce((sum, value) => sum + value, 0) / values.length : null;
};

// 90 days as 7-day groups, counted back from today, each the average over its logged days. Today
// counts only once its diary is complete, or when it is the only logged day of its group.
export function weeklyBars(days: ReportDay[], today: string): ChartBar[] {
  const bars: ChartBar[] = [];
  for (let end = days.length - 1; end >= 0; end -= 7) {
    const group = days.slice(Math.max(0, end - 6), end + 1);
    const first = group[0];
    const last = group.at(-1);
    if (!first || !last) continue;
    const logged = group.filter((day) => day.logged);
    const settled = logged.filter((day) => !(day.date === today && !day.completed));
    const pool = settled.length ? settled : logged;
    const energy = lowerMean(pool.map(energyOf));
    const atLeast = pool.some((day) => day.totals.nutrients.energy_kcal.kind !== "complete");
    // Only days with a goal take part in the comparison, each against its goal plus exercise.
    const goalDays = pool.filter((day) => day.goal?.energy_kcal != null);
    const goalEnergy = lowerMean(goalDays.map(energyOf));
    const allowance = goalDays.length
      ? goalDays.reduce((sum, day) => sum + (day.goal?.energy_kcal ?? 0) + day.exercise_kcal, 0) /
        goalDays.length
      : null;
    const goalUnknown = goalDays.some((day) => day.totals.nutrients.energy_kcal.kind !== "complete");
    const difference = goalEnergy === null || allowance === null ? null : goalEnergy - allowance;
    const over = difference === null ? null : difference > 0 ? true : goalUnknown ? null : false;
    const sameMonth = first.date.slice(0, 7) === last.date.slice(0, 7);
    const monthStart = group.find((day) => day.date.endsWith("-01"));
    bars.push({
      key: first.date,
      label: `${sameMonth ? Number(first.date.slice(8)) : dayMonth(first.date)} – ${dayMonth(last.date)}`,
      axis: monthStart ? monthFormat.format(utc(monthStart.date)) : "",
      now: false,
      logged: pool.length > 0,
      energy,
      atLeast,
      partial: false,
      over,
      hasGoal: goalDays.length > 0,
      difference,
      macros: Object.fromEntries(
        MACROS.map((key) => [key, lowerMean(pool.map((day) => gramsOf(day, key)))]),
      ) as Record<Macro, number | null>,
      unit: "kcal a day",
    });
  }
  bars.reverse();
  const firstBar = bars[0];
  if (firstBar && firstBar.axis === "" && days[0]) firstBar.axis = monthFormat.format(utc(days[0].date));
  return bars;
}

// The macro segments of a bar, top to bottom, as shares of its energy: grams times 4, 4 and 9 kcal,
// scaled so the bar height stays the energy total. A bar without macros is one plain segment.
export function segmentsOf(bar: ChartBar): { key: string; share: number }[] {
  const kcal = MACROS.map((key) => (bar.macros[key] ?? 0) * KCAL_PER_GRAM[key]);
  const sum = kcal.reduce((total, value) => total + value, 0);
  if (sum <= 0) return [{ key: "plain", share: 1 }];
  return [2, 1, 0]
    .map((index) => ({ key: MACRO_NAME[MACROS[index] as Macro], share: (kcal[index] ?? 0) / sum }))
    .filter((segment) => segment.share > 0);
}

function barValue(bar: ChartBar) {
  if (!bar.logged) return "Not logged";
  if (bar.energy === null) return "Energy unknown";
  return `${bar.atLeast ? "at least " : ""}${formatKcal(bar.energy)}`;
}

function barDelta(bar: ChartBar) {
  if (!bar.logged) return "";
  if (bar.partial) return "Day in progress";
  if (bar.energy === null) return "";
  if (!bar.hasGoal || bar.difference === null) return "No goal";
  const difference = formatKcal(Math.abs(Math.round(bar.difference)));
  if (bar.over === true) return `${bar.atLeast ? "at least " : ""}${difference} over goal`;
  if (bar.over === false) return `${difference} under goal`;
  return "Some energy unknown";
}

function barMacros(bar: ChartBar) {
  if (!bar.logged || MACROS.every((key) => bar.macros[key] === null)) return "";
  return `${MACROS.map((key) => {
    const grams = bar.macros[key];
    return `${MACRO_SHORT[key]} ${grams === null ? "?" : formatNutrient(key, Math.round(grams))}`;
  }).join(" · ")} g`;
}

const PLOT = 150;
const CAP = 10;
const TOP = 20;
const AXIS = 24;
const CHART_HEIGHT = PLOT + CAP + TOP + AXIS;
const TIP_WIDTH = 192;
// Below this height the 2 px gaps between segments would leave no bar to see.
const TIGHT = 14;
const STAGGER = { 7: 55, 30: 16, 90: 36 } as const;

function EnergyBars({ bars, goal, period }: { bars: ChartBar[]; goal: number | null; period: Period }) {
  const [selected, setSelected] = useState<number | null>(null);
  const count = bars.length;
  const top = Math.max(1, goal ?? 0, ...bars.map((bar) => bar.energy ?? 0));
  const scale = (kcal: number) => Math.round((kcal / top) * PLOT);
  const capped = (bar: ChartBar) => bar.logged && (bar.atLeast || bar.energy === null);
  const barHeight = (bar: ChartBar) =>
    (bar.energy === null ? 0 : Math.max(2, scale(bar.energy))) + (capped(bar) ? CAP : 0);
  const chosen = selected === null ? undefined : bars[selected];

  // Escape closes the details wherever the focus is.
  useEffect(() => {
    if (selected === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelected(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selected]);

  // The details always sit above the chosen bar, so they never cover it. Over a tall bar they
  // rise above the chart, over the content there.
  let tip: CSSProperties | undefined;
  if (chosen && selected !== null) {
    const centre = ((selected + 0.5) / count) * 100;
    tip = {
      left: `clamp(0px, calc(${centre}% - ${TIP_WIDTH / 2}px), calc(100% - ${TIP_WIDTH}px))`,
      bottom: AXIS + barHeight(chosen) + 10,
    };
  }

  return (
    <div className={`ebars ebars--${period}`} style={{ height: CHART_HEIGHT }}>
      <div className="ebars__base" style={{ bottom: AXIS }} />
      {goal !== null && <div className="ebars__goal" style={{ bottom: AXIS + scale(goal) }} />}
      <ul className="ebars__columns" style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}>
        {bars.map((bar, index) => {
          const height = barHeight(bar);
          const delta = barDelta(bar);
          const macros = barMacros(bar);
          return (
            <li
              key={bar.key}
              className={
                selected !== null && selected !== index ? "ebars__col ebars__col--dim" : "ebars__col"
              }
              style={{ "--delay": `${index * STAGGER[period]}ms` } as CSSProperties}
            >
              {period === 7 && bar.energy !== null && (
                <span
                  className={bar.over ? "ebars__value ebars__value--over figure" : "ebars__value figure"}
                  style={{ bottom: AXIS + height + 4 }}
                  aria-hidden="true"
                >
                  {formatKcal(bar.energy)}
                </span>
              )}
              {bar.logged ? (
                <span
                  className={`ebar${bar.partial ? " ebar--partial" : ""}${height < TIGHT ? " ebar--tight" : ""}`}
                  style={{ height, bottom: AXIS }}
                  aria-hidden="true"
                >
                  {capped(bar) && <span className="ebar__cap" />}
                  {bar.energy !== null &&
                    segmentsOf(bar).map((segment) => (
                      <span
                        key={segment.key}
                        className={`ebar__seg ebar__seg--${segment.key}`}
                        style={{ flexGrow: segment.share }}
                      />
                    ))}
                </span>
              ) : (
                <span className="ebar ebar--empty" style={{ bottom: AXIS }} aria-hidden="true" />
              )}
              <span
                className={`ebars__axis${bar.now ? " ebars__axis--now" : ""}${period === 30 && index === count - 1 ? " ebars__axis--end" : ""}`}
                aria-hidden="true"
              >
                {bar.axis}
              </span>
              <button
                type="button"
                className="ebars__hit"
                aria-label={[
                  `${bar.label}: ${barValue(bar)}${bar.energy === null ? "" : ` ${bar.unit}`}`,
                  delta,
                  macros,
                ]
                  .filter(Boolean)
                  .join(", ")}
                aria-pressed={selected === index}
                onClick={() => setSelected(selected === index ? null : index)}
              />
            </li>
          );
        })}
      </ul>
      {chosen && tip && (
        <div key={selected} className="ebars__tip" style={tip} aria-hidden="true">
          <span className="ebars__tip-date">{chosen.label}</span>
          <span className="ebars__tip-value">
            <span className="figure">{barValue(chosen)}</span>
            {chosen.energy !== null && <span className="ebars__tip-unit"> {chosen.unit}</span>}
          </span>
          {barDelta(chosen) && <span className="ebars__tip-delta">{barDelta(chosen)}</span>}
          {barMacros(chosen) && <span className="ebars__tip-macros figure">{barMacros(chosen)}</span>}
        </div>
      )}
    </div>
  );
}

function DailyTable({ report, today }: { report: Report; today: string }) {
  return (
    <details className="chart-table">
      <summary>Daily values</summary>
      <table className="table table--compact">
        <caption className="visually-hidden">Daily energy</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col" className="num">
              Energy
            </th>
            <th scope="col" className="num">
              Goal
            </th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {report.days.map((day) => {
            const total = day.totals.nutrients.energy_kcal;
            return (
              <tr key={day.date}>
                <th scope="row">{formatShortDay(day.date)}</th>
                <td className="num">
                  {!day.logged
                    ? "–"
                    : total.kind === "unknown"
                      ? "unknown"
                      : `${total.kind === "at_least" ? "at least " : ""}${formatKcal(total.value)}`}
                </td>
                <td className="num">
                  {day.goal?.energy_kcal == null ? "–" : formatKcal(day.goal.energy_kcal)}
                </td>
                <td>
                  {dayStatus(day, today).text}
                  {day.completed ? ", complete" : ""}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </details>
  );
}

function MacroSplit({ report }: { report: Report }) {
  const split = report.stats.macro_split;
  const averages = report.stats.averages;
  if (!split?.shares) {
    return (
      <section aria-label="Macro split, share of energy" className="macro-split">
        <p className="macro-split__empty">No macros logged in this period.</p>
      </section>
    );
  }
  const shares = split.shares;
  return (
    <section aria-label="Macro split, share of energy" className="macro-split">
      <div
        className="split-bar"
        role="img"
        aria-label={MACROS.map(
          (key) => `${NUTRIENT_LABEL[key]} ${Math.round(shares[key].percent)} percent`,
        ).join(", ")}
      >
        {MACROS.map((key) => (
          <div
            key={key}
            className={`split-bar__part swatch--${MACRO_NAME[key]}`}
            style={{ width: `${shares[key].percent}%` }}
          />
        ))}
      </div>
      <p className="macro-split__caption">Share of energy, and the average per logged day</p>
      <dl className="macro-split__list">
        {MACROS.map((key) => {
          const average = averages?.[key];
          const goal = report.goal?.[key] ?? null;
          return (
            <div key={key} className="macro-split__item">
              <dt>
                <span className={`swatch swatch--${MACRO_NAME[key]}`} aria-hidden="true" />
                {NUTRIENT_LABEL[key]}
              </dt>
              <dd className="macro-split__value">
                {average ? (
                  <>
                    {average.days_with_unknown > 0 && <span className="macro-split__bound">at least </span>}
                    <span className="figure">{formatNutrient(key, Math.round(average.value))} g</span>
                  </>
                ) : (
                  "–"
                )}
              </dd>
              <dd className="macro-split__goal">
                {goal === null ? "no goal" : `of ${formatNutrient(key, goal)} g`} ·{" "}
                {Math.round(shares[key].percent)}%
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}

function notesOf(report: Report) {
  const { stats } = report;
  const notes: string[] = [];
  for (const key of ["energy_kcal", ...MACROS] as const) {
    const days = stats.averages?.[key].days_with_unknown ?? 0;
    if (days > 0) {
      notes.push(
        `${NUTRIENT_LABEL[key]} is unknown for some entries on ${days} ${days === 1 ? "day" : "days"}.`,
      );
    }
  }
  if (stats.macro_split && !stats.macro_split.complete) {
    const counts = MACROS.map((key) => [key, stats.macro_split?.unknown_entries[key] ?? 0] as const).filter(
      ([, count]) => count > 0,
    );
    notes.push(
      `The split leaves out ${counts
        .map(
          ([key, count]) =>
            `${count} ${count === 1 ? "entry" : "entries"} with unknown ${NUTRIENT_LABEL[key].toLowerCase()}`,
        )
        .join(" and ")}.`,
    );
  }
  return notes.join(" ");
}

function ReportView({ report, today, period }: { report: Report; today: string; period: Period }) {
  const { stats } = report;
  const average = stats.averages?.energy_kcal;
  const { adherence } = stats;
  const determinate = adherence.days_within_goal + adherence.days_over_goal;
  const goal = currentGoal(report.days);
  const bars = period === 90 ? weeklyBars(report.days, today) : dailyBars(report.days, today, period);
  const notes = notesOf(report);
  return (
    <>
      <section aria-label="Period summary" className="report-summary">
        <div className="report-summary__stats">
          <div className="report-stat">
            <span className="report-stat__label">Daily average</span>
            <span className="report-stat__value">
              {average ? (
                <>
                  {average.days_with_unknown > 0 && <span className="visually-hidden">at least </span>}
                  {formatKcal(average.value)}
                </>
              ) : (
                "–"
              )}
            </span>
            <span className="report-stat__sub">{goal ? `kcal of ${formatKcal(goal.value)}` : "kcal"}</span>
          </div>
          <div className="report-stat">
            <span className="report-stat__label">At or under goal</span>
            <span className="report-stat__value">
              {adherence.days_with_goal ? adherence.days_within_goal : "–"}
            </span>
            <span className="report-stat__sub">
              {adherence.days_with_goal
                ? `of ${determinate} ${determinate === 1 ? "day" : "days"}`
                : "no goal"}
            </span>
          </div>
        </div>
        <p className="report-summary__counts">
          <span>
            <strong>{stats.logged_days}</strong> logged
          </span>
          <span>
            <strong>{stats.completed_days}</strong> completed
          </span>
          <span>
            <strong>{stats.days - stats.logged_days}</strong> not logged
          </span>
          {adherence.days_indeterminate > 0 && (
            <span>
              <strong>{adherence.days_indeterminate}</strong> with unknown energy
            </span>
          )}
        </p>
      </section>

      <section aria-labelledby="energy-title" className="section">
        <div className="section__head">
          <h2 id="energy-title" className="section-title">
            Energy
          </h2>
          <span className="section__aside">{period === 90 ? "Weekly averages" : "Tap a bar"}</span>
        </div>
        <div className="group energy-group">
          <div className="energy-group__chart">
            <EnergyBars bars={bars} goal={goal?.value ?? null} period={period} />
            <div className="chart-legend">
              {goal && (
                <span className="chart-legend__item">
                  <span className="chart-legend__goal" aria-hidden="true" />
                  Goal {formatKcal(goal.value)} kcal
                  {goal.since ? ` from ${dayMonth(goal.since)}` : ""}
                </span>
              )}
              <span className="chart-legend__item">
                <span className="chart-legend__cap" aria-hidden="true" />
                Some energy unknown
              </span>
            </div>
          </div>
          <MacroSplit report={report} />
          <DailyTable report={report} today={today} />
        </div>
        {notes && <p className="group-note">{notes}</p>}
      </section>
    </>
  );
}

export function ReportsPage({ period }: { period: Period }) {
  usePageTitle("Reports");
  const navigate = useNavigate();
  const account = useQuery(queries.account);
  const today = account.data ? todayIn(account.data.time_zone) : undefined;
  const from = today ? addDays(today, 1 - period) : undefined;
  const report = useQuery({
    ...queries.report(from ?? "", today ?? ""),
    enabled: !!today && !!from,
  });
  const choose = (next: Period) =>
    navigate({ to: "/reports", search: { days: String(next) }, replace: true });

  return (
    <AppShell>
      <header className="app-header">
        <div className="app-header__inner reports-header">
          <h1>Reports</h1>
          <fieldset className="segmented">
            <legend className="visually-hidden">Period</legend>
            {PERIODS.map((option) => (
              <label key={option}>
                <input
                  type="radio"
                  name="report-period"
                  value={option}
                  checked={option === period}
                  onChange={() => void choose(option)}
                />
                {option} days
              </label>
            ))}
          </fieldset>
          {from && today && (
            <span>
              {formatShortDay(from)} to {formatDay(today)}
            </span>
          )}
        </div>
      </header>
      <main className="app-main">
        {(account.isPending || report.isPending) && <Loading />}
        {report.isError && <ErrorMessage>{describeError(report.error)}</ErrorMessage>}
        {report.data && today && (
          <ReportView
            key={`${period}-${report.data.from}`}
            report={report.data}
            today={today}
            period={period}
          />
        )}
      </main>
    </AppShell>
  );
}
