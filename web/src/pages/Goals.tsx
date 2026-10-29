import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { diaryApi } from "../api/diary.ts";
import type { GoalRow } from "../api/diary-contract.ts";
import { isApiError } from "../api/http.ts";
import { AppShell } from "../components/AppShell.tsx";
import { ErrorMessage, Loading, SuccessMessage, WarningNotice } from "../components/ui.tsx";
import {
  formatDay,
  formatKcal,
  formatNutrient,
  MACROS,
  NUTRIENT_LABEL,
  newIdempotencyKey,
} from "../lib/diary.ts";
import { describeError } from "../lib/errors.ts";
import { queries } from "../lib/queries.ts";
import { usePageTitle } from "../lib/title.ts";
import { writeError } from "../lib/writes.tsx";

const describeGoal = (goal: GoalRow) =>
  [
    `${formatKcal(goal.energy_kcal ?? 0)} kcal`,
    ...MACROS.map((key) =>
      goal[key] === null
        ? null
        : `${NUTRIENT_LABEL[key].charAt(0)} ${formatNutrient(key, goal[key] as number)} g`,
    ),
  ]
    .filter(Boolean)
    .join(" · ");

function GoalForm({ today, current }: { today: string; current: GoalRow | null }) {
  const queryClient = useQueryClient();
  const prefix = useId();
  const [form, setForm] = useState({
    effective_from: today,
    energy_kcal: current?.energy_kcal?.toString() ?? "",
    protein_g: current?.protein_g?.toString() ?? "",
    carbohydrate_g: current?.carbohydrate_g?.toString() ?? "",
    fat_g: current?.fat_g?.toString() ?? "",
  });
  const backdated = form.effective_from !== "" && form.effective_from < today;
  // SDD 14: a backdated goal restates past reports. Say how many logged days before saving.
  const impact = useQuery({ ...queries.goalImpact(form.effective_from), enabled: backdated });
  const save = useMutation({
    retry: (failures, error) => failures < 1 && isApiError(error, 0),
    mutationFn: (key: string) => {
      const optional = (value: string) => (value.trim() === "" ? null : Number(value));
      return diaryApi.setGoal({
        idempotency_key: key,
        effective_from: form.effective_from,
        energy_kcal: Number(form.energy_kcal),
        protein_g: optional(form.protein_g),
        carbohydrate_g: optional(form.carbohydrate_g),
        fat_g: optional(form.fat_g),
      });
    },
    onSuccess: async (goals) => {
      queryClient.setQueryData(queries.goals.queryKey, goals);
      await Promise.all(
        [["diary"], ["reports"]].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    },
  });

  const valid =
    form.effective_from !== "" &&
    form.effective_from <= today &&
    form.energy_kcal.trim() !== "" &&
    Number(form.energy_kcal) >= 0 &&
    Number(form.energy_kcal) <= 10_000;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (valid) save.mutate(newIdempotencyKey());
  };
  const input = (name: keyof typeof form, label: string, extra: Record<string, unknown> = {}) => (
    <div className="field">
      <label htmlFor={`${prefix}-${name}`}>{label}</label>
      <input
        id={`${prefix}-${name}`}
        className="input"
        value={form[name]}
        onChange={(event) => {
          save.reset();
          setForm((values) => ({ ...values, [name]: event.target.value }));
        }}
        {...extra}
      />
    </div>
  );
  const number = { type: "number", inputMode: "decimal", min: 0, step: "any" };

  return (
    <form className="card card--padded" aria-labelledby="goal-form-title" onSubmit={submit} noValidate>
      <h2 id="goal-form-title">Set a goal</h2>
      {input("effective_from", "Starts on", { type: "date", max: today, required: true })}
      <div className="field-grid">
        {input("energy_kcal", "Energy, kcal *", { ...number, max: 10_000 })}
        {input("protein_g", "Protein, g", { ...number, max: 2000 })}
        {input("carbohydrate_g", "Carbs, g", { ...number, max: 2000 })}
        {input("fat_g", "Fat, g", { ...number, max: 2000 })}
      </div>
      <p className="small muted">Leave a macro empty for no target.</p>
      {backdated && (
        <WarningNotice>
          This goal starts on {formatDay(form.effective_from)}, before today. Saving it changes remaining
          values and reports from that day on
          {impact.data
            ? `, for ${impact.data.logged_days} logged ${impact.data.logged_days === 1 ? "day" : "days"}`
            : ""}
          .
        </WarningNotice>
      )}
      <button type="submit" className="btn btn--primary btn--medium" disabled={!valid || save.isPending}>
        {backdated ? "Save and restate past days" : "Save goal"}
      </button>
      {save.isSuccess && <SuccessMessage>Goal saved.</SuccessMessage>}
      <ErrorMessage>{save.isError && writeError(save.error)}</ErrorMessage>
    </form>
  );
}

export function GoalsPage() {
  usePageTitle("Daily goals");
  const goals = useQuery(queries.goals);

  return (
    <AppShell>
      <header className="app-header">
        <div className="app-header__inner">
          <h1>Daily goals</h1>
          {goals.data && (
            <span className="text-14 muted">
              {goals.data.current
                ? `${describeGoal(goals.data.current)}, from ${formatDay(goals.data.current.effective_from)}`
                : "No goal yet."}
            </span>
          )}
        </div>
      </header>
      <main className="app-main">
        {goals.isPending && <Loading />}
        {goals.isError && <ErrorMessage>{describeError(goals.error)}</ErrorMessage>}
        {goals.data && (
          <>
            <GoalForm
              key={goals.data.current?.effective_from ?? "none"}
              today={goals.data.today}
              current={goals.data.current}
            />
            <section aria-labelledby="history-title" className="card">
              <h2 id="history-title" className="card__title">
                History
              </h2>
              {goals.data.history.length === 0 ? (
                <p className="card__empty">No goals yet. Reports show no target before the first goal.</p>
              ) : (
                <ul className="list">
                  {goals.data.history.map((goal) => (
                    <li key={goal.effective_from} className="history-row">
                      <span className="history-row__date">From {formatDay(goal.effective_from)}</span>
                      <span className="small muted">{describeGoal(goal)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </main>
    </AppShell>
  );
}
