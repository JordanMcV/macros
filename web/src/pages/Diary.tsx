import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { diaryApi } from "../api/diary.ts";
import type {
  CopyMealRequest,
  CopyMealResult,
  Day,
  DeleteEntriesRequest,
  DeleteEntriesResult,
  Entry,
  Meal,
  QuickAddRequest,
  QuickAddResult,
  SetDayRequest,
  SetDayResult,
  UpdateEntryRequest,
  UpdateEntryResult,
} from "../api/diary-contract.ts";
import { ApiError, isApiError } from "../api/http.ts";
import { AppShell } from "../components/AppShell.tsx";
import { AmountField, CountStepper } from "../components/FoodBrowser.tsx";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CirclePlusIcon,
  MoreIcon,
} from "../components/icons.tsx";
import { UndoToast } from "../components/UndoToast.tsx";
import { ErrorMessage, Loading } from "../components/ui.tsx";
import {
  addDays,
  describeClient,
  describeQuantity,
  describeTotal,
  entriesText,
  entryUnknowns,
  formatDay,
  formatKcal,
  formatMonth,
  formatNutrient,
  formatShortDay,
  MACROS,
  MEAL_LABEL,
  MEAL_ORDER,
  NUTRIENT_LABEL,
  quantityParts,
  todayIn,
  unknownNote,
} from "../lib/diary.ts";
import { describeError } from "../lib/errors.ts";
import { focusElement } from "../lib/focus.ts";
import { queries } from "../lib/queries.ts";
import { usePageTitle } from "../lib/title.ts";
import { ambiguousFailure, useDiaryWrite, writeError } from "../lib/writes.tsx";
import { AddToSavedMealsSheet } from "./SavedMeals.tsx";

const MACRO_CLASS = { protein_g: "bar--protein", carbohydrate_g: "bar--carbs", fat_g: "bar--fat" } as const;

const weekdayFormat = new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" });
const dayMonthFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const utcDate = (date: string) => new Date(`${date}T00:00:00Z`);

function useToday() {
  const account = useQuery(queries.account);
  return account.data ? todayIn(account.data.time_zone) : undefined;
}

// --- Date bar and calendar ---

function Calendar({ date, onClose }: { date: string; onClose: () => void }) {
  const [month, setMonth] = useState(date.slice(0, 7));
  const calendar = useQuery(queries.calendar(month));
  const navigate = useNavigate();
  const today = useToday();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => focusElement(heading.current), []);

  const first = `${month}-01`;
  // Weeks start on Monday. getUTCDay is 0 for Sunday.
  const lead = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7;
  const days: string[] = [];
  for (let day = first; day.startsWith(month); day = addDays(day, 1)) days.push(day);
  const marks = new Map((calendar.data?.days ?? []).map((day) => [day.date, day]));
  const shift = (months: number) => {
    const [year, monthNumber] = month.split("-").map(Number) as [number, number];
    const next = new Date(Date.UTC(year, monthNumber - 1 + months, 1));
    setMonth(next.toISOString().slice(0, 7));
  };

  return (
    <section
      className="calendar"
      aria-labelledby="calendar-title"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <div className="calendar__head">
        <button
          type="button"
          className="btn btn--ghost btn--icon"
          aria-label="Previous month"
          onClick={() => shift(-1)}
        >
          <ChevronLeftIcon />
        </button>
        <h2 id="calendar-title" ref={heading} tabIndex={-1}>
          {formatMonth(month)}
        </h2>
        <button
          type="button"
          className="btn btn--ghost btn--icon"
          aria-label="Next month"
          onClick={() => shift(1)}
        >
          <ChevronRightIcon />
        </button>
      </div>
      <div className="calendar__grid">
        {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((name) => (
          <span key={name} className="calendar__weekday" aria-hidden="true">
            {name}
          </span>
        ))}
        {Array.from({ length: lead }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed blank cells before the first day.
          <span key={`blank-${index}`} aria-hidden="true" />
        ))}
        {days.map((day) => {
          const mark = marks.get(day);
          const status = [
            mark?.entries ? entriesText(mark.entries) : null,
            mark?.completed ? "complete" : null,
            day === today ? "today" : null,
          ].filter(Boolean);
          return (
            <button
              key={day}
              type="button"
              className="calendar__day"
              aria-current={day === date ? "date" : undefined}
              aria-label={[formatShortDay(day), ...status].join(", ")}
              onClick={() => {
                onClose();
                void navigate({ to: "/diary/$date", params: { date: day } });
              }}
            >
              <span>{Number(day.slice(8))}</span>
              {mark?.completed ? (
                <span className="calendar__mark calendar__mark--complete" aria-hidden="true">
                  ✓
                </span>
              ) : mark?.entries ? (
                <span className="calendar__mark" aria-hidden="true">
                  •
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      <p className="small muted">• has entries · ✓ complete</p>
      {calendar.isError && <ErrorMessage>{describeError(calendar.error)}</ErrorMessage>}
      <button type="button" className="btn btn--small" onClick={onClose}>
        Close
      </button>
    </section>
  );
}

function DateBar({ date, today }: { date: string; today: string | undefined }) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    toggle.current?.focus();
  };
  return (
    <header className="date-bar">
      <div className="date-bar__row">
        <Link
          to="/diary/$date"
          params={{ date: addDays(date, -1) }}
          className="icon-link"
          aria-label="Previous day"
        >
          <ChevronLeftIcon size={22} />
        </Link>
        <div className="date-bar__end">
          {today && (
            <Link
              to="/diary/$date"
              params={{ date: today }}
              className="date-bar__today"
              aria-current={date === today ? "date" : undefined}
            >
              Today
            </Link>
          )}
          <Link
            to="/diary/$date"
            params={{ date: addDays(date, 1) }}
            className="icon-link"
            aria-label="Next day"
          >
            <ChevronRightIcon size={22} />
          </Link>
        </div>
      </div>
      <button
        type="button"
        ref={toggle}
        className="date-title"
        aria-expanded={open}
        aria-label={`${formatDay(date)}, choose a date`}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="large-title">{weekdayFormat.format(utcDate(date))}</span>
        <span className="large-title__sub date-title__sub">
          {dayMonthFormat.format(utcDate(date))}
          <ChevronDownIcon size={16} />
        </span>
      </button>
      {open && <Calendar date={date} onClose={close} />}
    </header>
  );
}

// --- Summary ---

function Summary({ day }: { day: Day }) {
  const energy = day.remaining?.energy_kcal ?? null;
  const over = energy !== null && energy.remaining < 0;
  // With unknown entries the food total is a minimum: what remains is a maximum, an overage a minimum.
  const bound = over ? "at least" : "at most";
  const note = unknownNote(
    (["energy_kcal", ...MACROS] as const).map((key) => [key, day.totals.nutrients[key]]),
  );

  return (
    <section aria-label="Day summary" className="summary">
      {energy ? (
        <div className="summary__energy">
          <p className="summary__hero">
            <span className={over ? "summary__big summary__big--over" : "summary__big"}>
              {energy.unknown_entries > 0 && <span className="visually-hidden">{bound} </span>}
              {formatKcal(Math.abs(energy.remaining))}
            </span>
            <span className="summary__unit">{over ? "kcal over" : "kcal left"}</span>
          </p>
          <p className="summary__sum figure">
            {formatKcal(energy.goal)} goal − {energy.unknown_entries > 0 && "at least "}
            {formatKcal(energy.food)} food + {formatKcal(energy.exercise)} exercise
          </p>
        </div>
      ) : (
        <div className="summary__energy">
          <p className="summary__hero">
            <span className="summary__big">
              {describeTotal("energy_kcal", day.totals.nutrients.energy_kcal)}
            </span>
            <span className="summary__unit">eaten</span>
          </p>
          <p className="summary__note">
            No goal for this date. <Link to="/goals">Set a goal</Link> to see what remains.
          </p>
        </div>
      )}
      <div className="summary__macros">
        {MACROS.map((key) => {
          const total = day.totals.nutrients[key];
          const goal = day.goal?.[key] ?? null;
          const food = total.kind === "unknown" ? 0 : total.value;
          const percent = goal ? Math.min(100, (food / goal) * 100) : 0;
          return (
            <div key={key} className="macro">
              <div className="macro__label">
                <span className="macro__name">{NUTRIENT_LABEL[key]}</span>
                <span>
                  {total.kind === "at_least" && "at least "}
                  <span className="figure">
                    {total.kind === "unknown" ? "unknown" : formatNutrient(key, total.value)}
                    {goal !== null ? <span className="unit"> / {formatNutrient(key, goal)} g</span> : " g"}
                  </span>
                </span>
              </div>
              {goal !== null && (
                <div className="bar" aria-hidden="true">
                  <div className={`bar__fill ${MACRO_CLASS[key]}`} style={{ width: `${percent}%` }} />
                </div>
              )}
            </div>
          );
        })}
      </div>
      {note && <p className="summary__note">{note}</p>}
    </section>
  );
}

// --- Entries ---

function EntryEditor({
  entry,
  conflict,
  onConflict,
  onDone,
}: {
  entry: Entry;
  conflict: boolean;
  onConflict: () => void;
  onDone: () => void;
}) {
  const parts = entry.quantity ? quantityParts(entry.quantity) : null;
  const initialAmount = !parts ? "" : String(parts.kind === "serving" ? parts.count : parts.value);
  const [amount, setAmount] = useState(initialAmount);
  const [meal, setMeal] = useState<Meal>(entry.meal);
  const mealId = useId();

  const update = useDiaryWrite<UpdateEntryRequest, UpdateEntryResult>({
    send: diaryApi.updateEntry,
    describe: () => `Updated ${entry.food_label}.`,
    onSuccess: onDone,
    onError: (error) => {
      if (isApiError(error, 409) && error.code === "version_conflict") onConflict();
    },
  });
  const remove = useDiaryWrite<DeleteEntriesRequest, DeleteEntriesResult>({
    send: diaryApi.deleteEntries,
    describe: () => `Deleted ${entry.food_label}.`,
    onSuccess: onDone,
  });

  const unchanged = amount === initialAmount && meal === entry.meal;
  const invalid = parts !== null && !(Number(amount) > 0);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (unchanged || invalid) return;
    const value = Number(amount);
    const quantity =
      !parts || amount === initialAmount
        ? undefined
        : parts.kind === "serving"
          ? { serving_id: parts.servingId, count: value }
          : parts.kind === "grams"
            ? { grams: value }
            : { millilitres: value };
    update.run({
      entry_id: entry.entry_id,
      version: entry.version,
      ...(quantity ? { quantity } : {}),
      ...(meal !== entry.meal ? { meal } : {}),
    });
  };
  // A conflict reloads the day; this editor then mounts again with the fresh entry.
  const error = update.error ?? remove.error;

  return (
    <form className="entry-editor" onSubmit={submit} aria-label={`Edit ${entry.food_label}`}>
      <div className="entry-editor__fields">
        {parts &&
          (parts.kind === "serving" ? (
            <CountStepper
              label={`Servings of ${entry.serving_label ?? "the serving"}`}
              value={amount}
              invalid={invalid}
              onChange={setAmount}
            />
          ) : (
            <AmountField unit={parts.kind} value={amount} invalid={invalid} onChange={setAmount} />
          ))}
        <div className="field">
          <label htmlFor={mealId}>Meal</label>
          <select
            id={mealId}
            className="input"
            value={meal}
            onChange={(event) => setMeal(event.target.value as Meal)}
          >
            {MEAL_ORDER.map((option) => (
              <option key={option} value={option}>
                {MEAL_LABEL[option]}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="button-row entry-editor__actions">
        <button
          type="submit"
          className="btn btn--primary btn--small"
          disabled={unchanged || invalid || update.isPending}
        >
          Save
        </button>
        <button type="button" className="btn btn--small" onClick={onDone}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn--danger-text entry-editor__delete"
          disabled={remove.isPending}
          aria-busy={remove.isPending}
          onClick={() => remove.run({ entry_ids: [entry.entry_id] })}
        >
          Delete
        </button>
      </div>
      <ErrorMessage>
        {error ? writeError(error) : conflict ? writeError(new ApiError(409, "version_conflict", "")) : null}
      </ErrorMessage>
    </form>
  );
}

function EntryRow({ entry }: { entry: Entry }) {
  const [editing, setEditing] = useState(false);
  const [conflict, setConflict] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const energy = entry.nutrients.energy_kcal;
  const details = [describeQuantity(entry), describeClient(entry.client), entryUnknowns(entry)]
    .filter(Boolean)
    .join(" · ");
  const close = () => {
    setEditing(false);
    setConflict(false);
    button.current?.focus();
  };
  return (
    <li className="entry">
      <button
        type="button"
        ref={button}
        className="entry__button"
        aria-expanded={editing}
        onClick={() => setEditing((value) => !value)}
      >
        <span className="entry__text">
          <span className="entry__name">{entry.food_label}</span>
          <span className="group-row__sub">{details}</span>
        </span>
        <span className="entry__kcal figure">
          {energy === null ? "?" : formatKcal(energy)} <span className="unit">kcal</span>
        </span>
      </button>
      {editing && (
        <EntryEditor
          key={entry.version}
          entry={entry}
          conflict={conflict}
          onConflict={() => setConflict(true)}
          onDone={close}
        />
      )}
    </li>
  );
}

// --- Meal menu ---

// MAX_DELETE_ENTRIES in shared/src/mcp/common.ts. Importing it would bundle zod; a test checks it.
export const DELETE_LIMIT = 50;

type MealAction = "quick-add" | "copy-from" | "copy-to" | "add-to-saved" | "remove-all";

function QuickAddForm({ date, meal, onDone }: { date: string; meal: Meal; onDone: () => void }) {
  const [values, setValues] = useState({ label: "", energy: "", protein: "", carbs: "", fat: "" });
  const prefix = useId();
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const quickAdd = useDiaryWrite<QuickAddRequest, QuickAddResult>({
    send: diaryApi.quickAdd,
    describe: (_, body) => `Quick added ${body.label} to ${MEAL_LABEL[meal].toLowerCase()}.`,
    onSuccess: onDone,
  });
  const submit = () => {
    // Empty macros are left out: the tool's schema has no null for them.
    const macro = (key: "protein_g" | "carbohydrate_g" | "fat_g", value: string) =>
      value.trim() === "" ? {} : { [key]: Number(value) };
    quickAdd.run({
      date,
      meal,
      label: values.label.trim(),
      energy_kcal: Number(values.energy),
      ...macro("protein_g", values.protein),
      ...macro("carbohydrate_g", values.carbs),
      ...macro("fat_g", values.fat),
    });
  };
  const valid = values.label.trim() !== "" && values.energy.trim() !== "" && Number(values.energy) >= 0;
  const field = (name: keyof typeof values, label: string, numeric = true) => (
    <div className="field">
      <label htmlFor={`${prefix}-${name}`}>{label}</label>
      <input
        id={`${prefix}-${name}`}
        ref={name === "label" ? first : undefined}
        className="input"
        type={numeric ? "number" : "text"}
        inputMode={numeric ? "decimal" : undefined}
        min={numeric ? 0 : undefined}
        step={numeric ? "any" : undefined}
        maxLength={numeric ? undefined : 100}
        value={values[name]}
        onChange={(event) => setValues((current) => ({ ...current, [name]: event.target.value }))}
      />
    </div>
  );
  return (
    <form
      className="meal-panel"
      aria-label={`Quick add to ${MEAL_LABEL[meal].toLowerCase()}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) submit();
      }}
    >
      {field("label", "Label *", false)}
      <div className="field-grid">
        {field("energy", "Energy, kcal *")}
        {field("protein", "Protein, g")}
        {field("carbs", "Carbs, g")}
        {field("fat", "Fat, g")}
      </div>
      <div className="button-row">
        <button type="submit" className="btn btn--primary btn--small" disabled={!valid || quickAdd.isPending}>
          Quick add
        </button>
        <button type="button" className="btn btn--small" onClick={onDone}>
          Cancel
        </button>
      </div>
      <ErrorMessage>{quickAdd.isError && writeError(quickAdd.error)}</ErrorMessage>
    </form>
  );
}

function CopyForm({
  date,
  meal,
  direction,
  onDone,
}: {
  date: string;
  meal: Meal;
  direction: "from" | "to";
  onDone: () => void;
}) {
  const [other, setOther] = useState(addDays(date, direction === "from" ? -1 : 1));
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  const mealName = MEAL_LABEL[meal].toLowerCase();
  const copy = useDiaryWrite<CopyMealRequest, CopyMealResult>({
    send: diaryApi.copyMeal,
    describe: (result, body) =>
      result.items.length === 0
        ? `There was nothing to copy in ${mealName} on ${formatShortDay(body.from_date)}.`
        : `Copied ${entriesText(result.items.length)} to ${mealName} on ${formatShortDay(body.to_date)}.`,
    onSuccess: onDone,
  });
  return (
    <form
      className="meal-panel"
      aria-label={direction === "from" ? `Copy ${mealName} from a date` : `Copy ${mealName} to a date`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!other || other === date) return;
        copy.run({
          from_date: direction === "from" ? other : date,
          to_date: direction === "from" ? date : other,
          meal,
          to_meal: meal,
        });
      }}
    >
      <div className="field">
        <label htmlFor={id}>{direction === "from" ? `Copy ${mealName} from` : `Copy ${mealName} to`}</label>
        <input
          id={id}
          ref={field}
          className="input"
          type="date"
          value={other}
          required
          onChange={(event) => setOther(event.target.value)}
        />
      </div>
      <div className="button-row">
        <button
          type="submit"
          className="btn btn--primary btn--small"
          disabled={!other || other === date || copy.isPending}
        >
          Copy
        </button>
        <button type="button" className="btn btn--small" onClick={onDone}>
          Cancel
        </button>
      </div>
      <ErrorMessage>{copy.isError && writeError(copy.error)}</ErrorMessage>
    </form>
  );
}

function RemoveAll({ meal, entries, onDone }: { meal: Meal; entries: Entry[]; onDone: () => void }) {
  const mealName = MEAL_LABEL[meal].toLowerCase();
  const question = useRef<HTMLParagraphElement>(null);
  useEffect(() => focusElement(question.current), []);
  const remove = useDiaryWrite<DeleteEntriesRequest, DeleteEntriesResult>({
    send: diaryApi.deleteEntries,
    describe: (_, body) => `Removed ${entriesText(body.entry_ids.length)} from ${mealName}.`,
    onSuccess: onDone,
  });
  return (
    <div className="meal-panel">
      <p className="text-14" ref={question}>
        Remove all {entriesText(entries.length)} from {mealName}? You can undo this afterwards.
      </p>
      <div className="button-row">
        <button
          type="button"
          className="btn btn--danger"
          disabled={remove.isPending}
          onClick={() => remove.run({ entry_ids: entries.map((entry) => entry.entry_id) })}
        >
          Remove all
        </button>
        <button type="button" className="btn btn--small" onClick={onDone}>
          Cancel
        </button>
      </div>
      <ErrorMessage>{remove.isError && writeError(remove.error)}</ErrorMessage>
    </div>
  );
}

function MealSection({ day, meal }: { day: Day; meal: Meal }) {
  const section = day.meals[meal];
  const [menuOpen, setMenuOpen] = useState(false);
  const [action, setAction] = useState<MealAction>();
  const menuId = useId();
  const menuButton = useRef<HTMLButtonElement>(null);
  const headingId = `meal-${meal}`;
  const energy = section.totals.nutrients.energy_kcal;
  const empty = section.entries.length === 0;
  // One operation, so one undo: delete_entries takes at most DELETE_LIMIT ids.
  const tooMany = section.entries.length > DELETE_LIMIT;
  const choose = (next: MealAction) => {
    setMenuOpen(false);
    setAction(next);
  };
  const done = () => {
    setAction(undefined);
    menuButton.current?.focus();
  };

  return (
    <section aria-labelledby={headingId} className="section meal">
      <div className="section__head meal__head">
        <h2 id={headingId} className="section-title">
          {MEAL_LABEL[meal]}
        </h2>
        <button
          type="button"
          ref={menuButton}
          className="btn btn--ghost btn--icon meal__menu-button"
          aria-label={`${MEAL_LABEL[meal]} options`}
          aria-expanded={menuOpen}
          aria-controls={menuId}
          onClick={() => setMenuOpen((value) => !value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setMenuOpen(false);
          }}
        >
          <MoreIcon />
        </button>
        <span className={empty ? "meal__kcal meal__kcal--empty" : "meal__kcal"}>
          {energy.kind === "unknown" ? (
            "kcal unknown"
          ) : (
            <>
              {energy.kind === "at_least" && "at least "}
              <span className="figure">
                {formatKcal(energy.value)} <span className="unit">kcal</span>
              </span>
            </>
          )}
        </span>
        {menuOpen && (
          <div className="row-menu meal__menu" id={menuId}>
            <button type="button" onClick={() => choose("quick-add")}>
              Quick add
            </button>
            <button type="button" onClick={() => choose("copy-from")}>
              Copy from a date
            </button>
            <button type="button" onClick={() => choose("copy-to")} disabled={empty}>
              Copy to a date
            </button>
            <button type="button" onClick={() => choose("add-to-saved")} disabled={empty}>
              Add to Saved meals
            </button>
            <button type="button" onClick={() => choose("remove-all")} disabled={empty || tooMany}>
              Remove all
            </button>
            {tooMany && (
              <p className="small muted row-menu__note">
                Remove all works for up to {DELETE_LIMIT} entries. Delete some entries one by one first.
              </p>
            )}
          </div>
        )}
      </div>
      {action === "quick-add" && <QuickAddForm date={day.date} meal={meal} onDone={done} />}
      {action === "copy-from" && <CopyForm date={day.date} meal={meal} direction="from" onDone={done} />}
      {action === "copy-to" && <CopyForm date={day.date} meal={meal} direction="to" onDone={done} />}
      {action === "add-to-saved" && <AddToSavedMealsSheet day={day} meal={meal} onClose={done} />}
      {action === "remove-all" && <RemoveAll meal={meal} entries={section.entries} onDone={done} />}
      <ul className="group entries">
        {section.entries.map((entry) => (
          <EntryRow key={entry.entry_id} entry={entry} />
        ))}
        <li>
          <Link
            to="/diary/$date/add"
            params={{ date: day.date }}
            search={{ meal }}
            className="group-row group-row--action meal__add"
            aria-label={`Add food to ${MEAL_LABEL[meal].toLowerCase()}`}
          >
            <CirclePlusIcon size={22} />
            Add food
          </Link>
        </li>
      </ul>
    </section>
  );
}

// --- Water, exercise, notes, completion ---

const UNKNOWN = Symbol("unknown");

interface Field<T> {
  saved: T | typeof UNKNOWN;
  desired: T;
  inFlight: boolean;
}

type FieldName = "exercise_kcal" | "notes";

const WATER_STEP_ML = 250;

function DayFooter({ day }: { day: Day }) {
  const [exercise, setExercise] = useState(String(day.exercise_kcal ?? 0));
  // The field shows 0 when there is no manual value; only typing in it sets one.
  const exerciseEdited = useRef(false);
  const [notes, setNotes] = useState(day.notes ?? "");
  const exerciseId = useId();
  const notesId = useId();
  const water = day.water_ml ?? 0;
  // Per field, one save at a time: the value the server has, the value the user wants now, and
  // whether a save is in flight. When a save settles, any newer value goes out with a new key, so
  // the server ends at what the user last left, whatever order the answers come in. After an
  // ambiguous failure the server's value is unknown, so the next value always goes out.
  const fields = useRef({
    // null: no manual value, so Apple Health active energy may apply. An explicit 0 differs from it.
    exercise_kcal: {
      saved: day.exercise_kcal ?? null,
      desired: day.exercise_kcal ?? null,
      inFlight: false,
    } as Field<number | null>,
    notes: { saved: day.notes ?? null, desired: day.notes ?? null, inFlight: false } as Field<string | null>,
  });
  const setDay = useDiaryWrite<SetDayRequest, SetDayResult>({
    send: diaryApi.setDay,
    describe: (result, body) => {
      if (body.completed !== undefined) {
        return result.completed ? `Diary complete for ${formatShortDay(day.date)}.` : "Diary reopened.";
      }
      if (body.water_ml !== undefined)
        return `Water ${new Intl.NumberFormat("en-GB").format(result.water_ml ?? 0)} ml.`;
      if (body.exercise_kcal !== undefined) return "Exercise saved.";
      return "Notes saved.";
    },
    undoable: false,
    onSuccess: (_, body) => settle(body, true),
    onError: (error, body) => settle(body, false, error),
  });

  function send(name: FieldName) {
    const state = fields.current[name];
    if (state.inFlight || state.desired === state.saved) return;
    state.inFlight = true;
    setDay.run({ date: day.date, [name]: state.desired });
  }
  function settle(body: SetDayRequest, ok: boolean, error?: unknown) {
    for (const name of ["exercise_kcal", "notes"] as const) {
      if (body[name] === undefined) continue;
      const state = fields.current[name];
      state.inFlight = false;
      if (ok) state.saved = body[name] as never;
      else if (ambiguousFailure(error)) state.saved = UNKNOWN;
      // After a failure, send again only a value the user changed meanwhile; the same value waits
      // for the next blur.
      if (ok || state.desired !== body[name]) send(name);
    }
  }
  const saveExercise = () => {
    const value = Number(exercise);
    if (!exerciseEdited.current || exercise.trim() === "" || !(value >= 0)) return;
    fields.current.exercise_kcal.desired = value;
    send("exercise_kcal");
  };
  const saveNotes = () => {
    fields.current.notes.desired = notes.trim() === "" ? null : notes;
    send("notes");
  };

  return (
    <>
      <section aria-label="Water, exercise and notes" className="group day-footer">
        <div className="group-row day-footer__row">
          <span className="day-footer__label">Water</span>
          <span className="day-footer__value figure">{new Intl.NumberFormat("en-GB").format(water)} ml</span>
          <button
            aria-label={`+ ${WATER_STEP_ML} ml water`}
            type="button"
            className="pill-button"
            disabled={setDay.isPending}
            onClick={() => setDay.run({ date: day.date, water_ml: water + WATER_STEP_ML })}
          >
            + {WATER_STEP_ML} ml
          </button>
        </div>
        <div className="group-row day-footer__row">
          <label htmlFor={exerciseId} className="day-footer__label">
            Exercise
          </label>
          <input
            id={exerciseId}
            className="inline-input figure"
            type="number"
            inputMode="numeric"
            min={0}
            max={10000}
            value={exercise}
            onChange={(event) => {
              exerciseEdited.current = true;
              setExercise(event.target.value);
            }}
            onBlur={saveExercise}
            onKeyDown={(event) => {
              if (event.key === "Enter") saveExercise();
            }}
          />
          <span className="unit">kcal</span>
        </div>
        <div className="day-footer__notes">
          <label htmlFor={notesId} className="group-row__sub">
            Notes
          </label>
          <textarea
            id={notesId}
            className="inline-textarea"
            rows={2}
            maxLength={2000}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            onBlur={saveNotes}
          />
        </div>
      </section>
      <ErrorMessage>{setDay.isError && writeError(setDay.error)}</ErrorMessage>
      {day.completed ? (
        <div className="complete-state">
          <p className="message message--success">
            Diary complete
            {day.edited_after_completion && <span className="muted"> · edited after completion</span>}
          </p>
          <button
            type="button"
            className="btn btn--tint-text"
            disabled={setDay.isPending}
            onClick={() => setDay.run({ date: day.date, completed: false })}
          >
            Reopen diary
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="btn btn--primary btn--large btn--block"
          disabled={setDay.isPending}
          onClick={() => setDay.run({ date: day.date, completed: true })}
        >
          Complete diary
        </button>
      )}
    </>
  );
}

// --- Page ---

export function DiaryPage({ date }: { date: string }) {
  usePageTitle(`Diary, ${formatDay(date)}`);
  const today = useToday();
  const day = useQuery(queries.day(date));

  return (
    <AppShell>
      <DateBar date={date} today={today} />
      <main className="diary">
        <h1 className="visually-hidden">Diary, {formatDay(date)}</h1>
        {day.isPending && <Loading />}
        {day.isError && <ErrorMessage>{describeError(day.error)}</ErrorMessage>}
        {day.data && (
          <>
            <Summary day={day.data} />
            {MEAL_ORDER.map((meal) => (
              <MealSection key={meal} day={day.data} meal={meal} />
            ))}
            <DayFooter key={day.data.date} day={day.data} />
          </>
        )}
      </main>
      <UndoToast />
    </AppShell>
  );
}
