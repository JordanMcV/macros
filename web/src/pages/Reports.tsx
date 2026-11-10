import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import type { Report, ReportDay } from "../api/diary-contract.ts";
import { AppShell } from "../components/AppShell.tsx";
import { AlertIcon, InfoIcon } from "../components/icons.tsx";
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

export const PERIODS = [7, 90] as const;
export type Period = (typeof PERIODS)[number];

const MACRO_CLASS = { protein_g: "bar--protein", carbohydrate_g: "bar--carbs", fat_g: "bar--fat" } as const;

const dayEnergy = (day: ReportDay) => {
  const total = day.totals.nutrients.energy_kcal;
  return total.kind === "unknown" ? null : total.value;
};

type DayKind = "within" | "over" | "empty" | "unknown" | "neutral" | "today";

// The status of a day, in words as well as the kind that picks its colour.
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

const GRID_LEGEND: { kind: DayKind; label: string }[] = [
  { kind: "within", label: "At or under goal" },
  { kind: "over", label: "Over goal" },
  { kind: "empty", label: "Not logged" },
  { kind: "unknown", label: "Some energy unknown" },
  { kind: "neutral", label: "No goal set" },
  { kind: "today", label: "Today, not complete" },
];

const weekdayIndex = (date: string) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
const monthFormat = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });
const monthOf = (date: string) => monthFormat.format(new Date(`${date}T00:00:00Z`));
const dayMonthFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

// Monday-first weeks for the grid. Days before the period pad the first week and stay hidden.
// A week that holds the first day of a month is labelled with that month; the first week, with the
// period's month when no month starts in it.
function weeksOf(days: ReportDay[]) {
  const first = days[0];
  if (!first) return [];
  const lead = weekdayIndex(first.date);
  const cells = [
    ...Array.from({ length: lead }, (_, index) => ({ date: addDays(first.date, index - lead), day: null })),
    ...days.map((day) => ({ date: day.date, day })),
  ];
  const weeks = [];
  for (let start = 0; start < cells.length; start += 7) {
    const week = cells.slice(start, start + 7);
    const monthStart = week.find((cell) => cell.day && cell.date.endsWith("-01"));
    const label = monthStart?.date ?? (start === 0 ? first.date : undefined);
    weeks.push({ key: week[0]?.date ?? "", month: label ? monthOf(label) : "", cells: week });
  }
  return weeks;
}

// The goal of the last day, and the day it started when it changed or began within the period.
function currentGoal(days: ReportDay[]) {
  const goals = days.map((day) => day.goal?.energy_kcal ?? null);
  const latest = goals.at(-1) ?? null;
  if (latest === null) return null;
  let since = goals.length - 1;
  while (since > 0 && goals[since - 1] === latest) since--;
  return { value: latest, since: since === 0 ? null : days[since]?.date };
}

function LegendToggle() {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointer = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  return (
    <div ref={container} className="legend-toggle">
      <button
        type="button"
        className="btn btn--icon btn--transparent legend-toggle__button"
        aria-label="What the colours mean"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen(!open)}
      >
        <InfoIcon size={18} />
      </button>
      <ul id={panelId} className="legend-toggle__panel" hidden={!open}>
        {GRID_LEGEND.map(({ kind, label }) => (
          <li key={kind}>
            <span className={`heatmap__day heatmap__day--${kind} legend-toggle__swatch`} aria-hidden="true" />
            {label}
          </li>
        ))}
      </ul>
    </div>
  );
}

function CalendarGrid({ report, today }: { report: Report; today: string }) {
  return (
    <figure
      className="heatmap"
      aria-label={`Daily energy for ${report.days.length} days, one square per day. The table below lists each day.`}
      role="img"
    >
      {weeksOf(report.days).map((week) => (
        <div key={week.key} className="heatmap__week">
          <span className="heatmap__month">{week.month}</span>
          {week.cells.map(({ date, day }) => {
            if (!day) return <span key={date} className="heatmap__day heatmap__day--pad" />;
            const status = dayStatus(day, today);
            return (
              <span
                key={date}
                className={`heatmap__day heatmap__day--${status.kind}`}
                title={`${formatShortDay(date)}: ${status.text}`}
              />
            );
          })}
        </div>
      ))}
    </figure>
  );
}

function BarChart({ report, today }: { report: Report; today: string }) {
  const goals = report.days.map((day) => day.goal?.energy_kcal ?? null);
  const top =
    Math.max(1, ...report.days.map((day) => dayEnergy(day) ?? 0), ...goals.map((goal) => goal ?? 0)) * 1.1;
  const sharedGoal = goals.every((goal) => goal === goals[0]) ? goals[0] : undefined;

  return (
    <>
      <figure
        className="chart"
        aria-label={`Daily energy for ${report.days.length} days. The table below lists each day.`}
        role="img"
      >
        {sharedGoal !== undefined && sharedGoal !== null && (
          <div className="chart__area" aria-hidden="true">
            <div className="chart__goal" style={{ bottom: `${(sharedGoal / top) * 100}%` }} />
          </div>
        )}
        <div className="chart__bars">
          {report.days.map((day) => {
            const energy = dayEnergy(day) ?? 0;
            const status = dayStatus(day, today);
            const goal = day.goal?.energy_kcal ?? null;
            return (
              <div key={day.date} className="chart__column">
                <div className="chart__plot">
                  {sharedGoal === undefined && goal !== null && (
                    <div className="chart__tick" style={{ bottom: `${(goal / top) * 100}%` }} />
                  )}
                  <div
                    className={`chart-bar chart-bar--${status.kind}`}
                    style={{ height: day.logged ? `${Math.max(1, (energy / top) * 100)}%` : "70%" }}
                  >
                    {!day.logged && <span className="chart-bar__text">Not logged</span>}
                  </div>
                </div>
                <span className={day.date === today ? "chart__label chart__label--today" : "chart__label"}>
                  {formatWeekday(day.date)}
                </span>
              </div>
            );
          })}
        </div>
      </figure>
      <div className="legend">
        <span className="legend-item">
          <span className="legend-swatch" aria-hidden="true" />
          At or under goal
        </span>
        <span className="legend-item">
          <span className="legend-swatch legend-swatch--over" aria-hidden="true" />
          Over goal
        </span>
        <span className="legend-item">
          <span className="legend-swatch legend-swatch--unknown" aria-hidden="true" />
          Energy unknown for some entries
        </span>
        <span className="legend-item">
          <span className="legend-swatch legend-swatch--today" aria-hidden="true" />
          Today, not complete
        </span>
      </div>
    </>
  );
}

function EnergyChart({ report, today, period }: { report: Report; today: string; period: Period }) {
  const goals = report.days.map((day) => day.goal?.energy_kcal ?? null);
  const sharedGoal = goals.every((goal) => goal === goals[0]) ? goals[0] : undefined;
  const goal = currentGoal(report.days);

  return (
    <section aria-labelledby="energy-title" className="card card--padded">
      <div className="panel__head energy-head">
        <div className="energy-head__title">
          <h2 id="energy-title">Energy against goal</h2>
          {period === 90 && <LegendToggle />}
        </div>
        {period === 7 && sharedGoal !== undefined && sharedGoal !== null && (
          <span className="legend-item">
            <span className="legend-goal" aria-hidden="true" />
            Goal {formatKcal(sharedGoal)}
          </span>
        )}
        {period === 90 && goal && (
          <span className="legend-item">
            Goal {formatKcal(goal.value)} kcal
            {goal.since ? ` from ${dayMonthFormat.format(new Date(`${goal.since}T00:00:00Z`))}` : ""}
          </span>
        )}
      </div>
      {period === 7 ? (
        <BarChart report={report} today={today} />
      ) : (
        <CalendarGrid report={report} today={today} />
      )}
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
    </section>
  );
}

function MacroSplit({ report }: { report: Report }) {
  const split = report.stats.macro_split;
  const averages = report.stats.averages;
  if (!split?.shares) {
    return (
      <section aria-labelledby="split-title" className="card card--padded">
        <h2 id="split-title">Macro split, share of energy</h2>
        <p className="text-14 muted">No macros logged in this period.</p>
      </section>
    );
  }
  const shares = split.shares;
  return (
    <section aria-labelledby="split-title" className="card card--padded">
      <h2 id="split-title">Macro split, share of energy</h2>
      <div
        className="split-bar"
        role="img"
        aria-label={MACROS.map((key) => `${NUTRIENT_LABEL[key]} ${shares[key].percent} percent`).join(", ")}
      >
        {MACROS.map((key) => (
          <div key={key} className={MACRO_CLASS[key]} style={{ width: `${shares[key].percent}%` }} />
        ))}
      </div>
      <table className="table table--compact split-table">
        <caption className="visually-hidden">Macros per day</caption>
        <thead>
          <tr>
            <th scope="col">Macro</th>
            <th scope="col" className="num">
              Avg per day
            </th>
            <th scope="col" className="num">
              Goal
            </th>
            <th scope="col" className="num">
              Share
            </th>
          </tr>
        </thead>
        <tbody>
          {MACROS.map((key) => {
            const average = averages?.[key];
            const goal = report.goal?.[key] ?? null;
            return (
              <tr key={key}>
                <th scope="row">
                  <span className={`dot ${MACRO_CLASS[key]}`} aria-hidden="true" />
                  {NUTRIENT_LABEL[key]}
                </th>
                <td className="num">
                  {average
                    ? `${average.days_with_unknown > 0 ? "at least " : ""}${formatNutrient(key, average.value)} g`
                    : "–"}
                </td>
                <td className="num">{goal === null ? "–" : `${formatNutrient(key, goal)} g`}</td>
                <td className="num">{shares[key].percent}%</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function Notes({ report }: { report: Report }) {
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
  if (notes.length === 0) return null;
  return (
    <p className="notice notice--warning notice--small">
      <AlertIcon size={16} />
      <span>{notes.join(" ")}</span>
    </p>
  );
}

function ReportView({ report, today, period }: { report: Report; today: string; period: Period }) {
  const { stats } = report;
  const average = stats.averages?.energy_kcal;
  const { adherence } = stats;
  const determinate = adherence.days_within_goal + adherence.days_over_goal;
  return (
    <>
      <section aria-label="Period summary" className="stat-grid">
        <div className="stat">
          <span className="small muted">Average energy</span>
          <span className="stat__value">
            {average ? (
              <>
                {formatKcal(average.value)} <span className="stat__unit">kcal</span>
              </>
            ) : (
              "–"
            )}
          </span>
        </div>
        <div className="stat">
          <span className="small muted">At or under goal</span>
          <span className="stat__value">
            {adherence.days_with_goal ? `${adherence.days_within_goal} of ${determinate}` : "–"}
          </span>
        </div>
        <div className="stat stat--wide">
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
        </div>
      </section>
      <EnergyChart report={report} today={today} period={period} />
      <MacroSplit report={report} />
      <Notes report={report} />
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
        <div className="app-header__inner">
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
            <span className="small muted">
              {formatShortDay(from)} to {formatDay(today)}
            </span>
          )}
        </div>
      </header>
      <main className="app-main">
        {(account.isPending || report.isPending) && <Loading />}
        {report.isError && <ErrorMessage>{describeError(report.error)}</ErrorMessage>}
        {report.data && today && <ReportView report={report.data} today={today} period={period} />}
      </main>
    </AppShell>
  );
}
