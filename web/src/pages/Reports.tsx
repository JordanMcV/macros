import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { Report, ReportDay } from "../api/diary-contract.ts";
import { AppShell } from "../components/AppShell.tsx";
import { AlertIcon } from "../components/icons.tsx";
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

const MACRO_CLASS = { protein_g: "bar--protein", carbohydrate_g: "bar--carbs", fat_g: "bar--fat" } as const;

const dayEnergy = (day: ReportDay) => {
  const total = day.totals.nutrients.energy_kcal;
  return total.kind === "unknown" ? null : total.value;
};

// The status each bar shows, in words as well as colour.
function barStatus(day: ReportDay, today: string) {
  if (!day.logged) return { className: "chart-bar chart-bar--empty", text: "not logged" };
  if (day.date === today && !day.completed)
    return { className: "chart-bar chart-bar--today", text: "so far" };
  switch (day.adherence) {
    case "over":
      return { className: "chart-bar chart-bar--over", text: "over goal" };
    case "within":
      return { className: "chart-bar", text: "at or under goal" };
    case "indeterminate":
      return { className: "chart-bar chart-bar--unknown", text: "some energy unknown" };
    default:
      return { className: "chart-bar chart-bar--neutral", text: "no goal" };
  }
}

function EnergyChart({ report, today, period }: { report: Report; today: string; period: Period }) {
  const goals = report.days.map((day) => day.goal?.energy_kcal ?? null);
  const top =
    Math.max(1, ...report.days.map((day) => dayEnergy(day) ?? 0), ...goals.map((goal) => goal ?? 0)) * 1.1;
  const sharedGoal = goals.every((goal) => goal === goals[0]) ? goals[0] : undefined;
  const label = (day: ReportDay) =>
    period === 7
      ? formatWeekday(day.date)
      : day.date.endsWith("-01") || formatWeekday(day.date) === "Mon"
        ? String(Number(day.date.slice(8)))
        : "";

  return (
    <section aria-labelledby="energy-title" className="card card--padded">
      <div className="panel__head">
        <h2 id="energy-title">Energy against goal</h2>
        {sharedGoal !== undefined && sharedGoal !== null && (
          <span className="legend-item">
            <span className="legend-goal" aria-hidden="true" />
            Goal {formatKcal(sharedGoal)}
          </span>
        )}
      </div>
      <figure
        className="chart"
        aria-label={`Daily energy for ${period} days. The table below lists each day.`}
        role="img"
      >
        {sharedGoal !== undefined && sharedGoal !== null && (
          <div className="chart__area" aria-hidden="true">
            <div className="chart__goal" style={{ bottom: `${(sharedGoal / top) * 100}%` }} />
          </div>
        )}
        <div className={`chart__bars chart__bars--${period}`}>
          {report.days.map((day) => {
            const energy = dayEnergy(day) ?? 0;
            const status = barStatus(day, today);
            const goal = day.goal?.energy_kcal ?? null;
            return (
              <div key={day.date} className="chart__column">
                <div className="chart__plot">
                  {sharedGoal === undefined && goal !== null && (
                    <div className="chart__tick" style={{ bottom: `${(goal / top) * 100}%` }} />
                  )}
                  <div
                    className={status.className}
                    style={{ height: day.logged ? `${Math.max(1, (energy / top) * 100)}%` : "70%" }}
                  >
                    {!day.logged && period === 7 && <span className="chart-bar__text">Not logged</span>}
                  </div>
                </div>
                <span className={day.date === today ? "chart__label chart__label--today" : "chart__label"}>
                  {label(day)}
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
                    {barStatus(day, today).text}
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
  if (stats.logged_days > 0) {
    notes.push(`Averages use the ${stats.logged_days} logged ${stats.logged_days === 1 ? "day" : "days"}.`);
  }
  for (const key of ["energy_kcal", ...MACROS] as const) {
    const days = stats.averages?.[key].days_with_unknown ?? 0;
    if (days > 0) {
      notes.push(
        `${NUTRIENT_LABEL[key]} is unknown for some entries on ${days} ${days === 1 ? "day" : "days"}, so the ${NUTRIENT_LABEL[key].toLowerCase()} average is a minimum.`,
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
  if (notes.length <= 1 && stats.adherence.days_indeterminate === 0) {
    return notes.length ? <p className="small muted">{notes[0]}</p> : null;
  }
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
            {average ? `${average.days_with_unknown > 0 ? "≥ " : ""}${formatKcal(average.value)}` : "–"}
          </span>
          <span className="small muted">
            {average && average.days_with_unknown > 0
              ? "kcal per logged day, at least"
              : "kcal per logged day"}
          </span>
        </div>
        <div className="stat">
          <span className="small muted">At or under goal</span>
          <span className="stat__value">
            {adherence.days_with_goal ? `${adherence.days_within_goal} of ${determinate}` : "–"}
          </span>
          <span className="small muted">
            {adherence.days_with_goal ? "logged days with a known total" : "no goal in this period"}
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
