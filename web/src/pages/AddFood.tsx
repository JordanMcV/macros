import { type Quantity, resolveAmount, roundNutrient, scaleNutrients } from "@macros/shared";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { diaryApi } from "../api/diary.ts";
import type {
  Food,
  LogFoodsRequest,
  LogFoodsResult,
  Meal,
  QuickAddRequest,
  QuickAddResult,
} from "../api/diary-contract.ts";
import { AlertIcon, ChevronLeftIcon, SearchIcon } from "../components/icons.tsx";
import { ErrorMessage, Loading } from "../components/ui.tsx";
import { foodMeta, formatDay, formatKcal, formatNutrient, MEAL_LABEL, servingText } from "../lib/diary.ts";
import { describeError } from "../lib/errors.ts";
import { queries } from "../lib/queries.ts";
import { usePageTitle } from "../lib/title.ts";
import { useDiaryWrite, writeError } from "../lib/writes.tsx";

export type FoodTab = "search" | "recent" | "frequent" | "mine";

const TABS: { id: FoodTab; label: string }[] = [
  { id: "search", label: "Search" },
  { id: "recent", label: "Recent" },
  { id: "frequent", label: "Frequent" },
  { id: "mine", label: "My foods" },
];

// A unit the picker offers: one of the food's servings, or its own basis unit.
type Unit = { kind: "serving"; servingId: string } | { kind: "grams" } | { kind: "millilitres" };

const unitKey = (unit: Unit) => (unit.kind === "serving" ? `serving:${unit.servingId}` : unit.kind);

function unitsFor(food: Food): Unit[] {
  const servings = food.servings.map((serving): Unit => ({ kind: "serving", servingId: serving.serving_id }));
  return [...servings, food.basis === "mass" ? { kind: "grams" } : { kind: "millilitres" }];
}

function quantityFor(unit: Unit, amount: number): Quantity {
  if (unit.kind === "serving") return { serving_id: unit.servingId, count: amount };
  return unit.kind === "grams" ? { grams: amount } : { millilitres: amount };
}

function initialUnit(food: Food, last?: Quantity): { unit: Unit; amount: number } {
  if (last && "serving_id" in last && last.serving_id !== undefined) {
    if (food.servings.some((serving) => serving.serving_id === last.serving_id)) {
      return { unit: { kind: "serving", servingId: last.serving_id }, amount: last.count };
    }
  }
  if (last && "grams" in last && last.grams !== undefined && food.basis === "mass") {
    return { unit: { kind: "grams" }, amount: last.grams };
  }
  if (last && "millilitres" in last && last.millilitres !== undefined && food.basis === "volume") {
    return { unit: { kind: "millilitres" }, amount: last.millilitres };
  }
  const first = food.servings[0];
  return first
    ? { unit: { kind: "serving", servingId: first.serving_id }, amount: 1 }
    : { unit: food.basis === "mass" ? { kind: "grams" } : { kind: "millilitres" }, amount: 100 };
}

// The same conversion and scaling the server runs, rounded with the shared display rules, so the
// preview matches the logged entry.
function preview(food: Food, quantity: Quantity) {
  const units = {
    basis: food.basis,
    servings: food.servings.map((serving) => ({
      id: serving.serving_id,
      grams: serving.grams,
      ml: serving.ml,
    })),
  };
  const resolved = resolveAmount(units, quantity);
  if (!resolved.ok) return { error: resolved.error.message };
  return { nutrients: scaleNutrients(food.per_100, resolved.value.amount) };
}

// "120 per slice" or "245 per 100 g", for a result row.
function rowEnergy(food: Food) {
  const serving = food.servings[0];
  const per = serving ? preview(food, { serving_id: serving.serving_id, count: 1 }) : null;
  const energy = per && "nutrients" in per && per.nutrients ? per.nutrients.energy_kcal : null;
  if (serving && energy !== null && energy !== undefined) {
    return {
      value: formatKcal(roundNutrient("energy_kcal", energy)),
      per: `per ${serving.label.replace(/^1 /, "")}`,
    };
  }
  const per100 = food.per_100.energy_kcal;
  return per100 === null
    ? null
    : { value: formatKcal(per100), per: food.basis === "mass" ? "per 100 g" : "per 100 ml" };
}

function SelectedFood({
  food,
  last,
  date,
  meal,
  onLogged,
}: {
  food: Food;
  last?: Quantity;
  date: string;
  meal: Meal;
  onLogged: (result: LogFoodsResult) => void;
}) {
  const start = initialUnit(food, last);
  const [unit, setUnit] = useState<Unit>(start.unit);
  const [amount, setAmount] = useState(String(start.amount));
  const servingId = useId();
  const amountId = useId();
  const countLabelId = useId();
  const heading = useRef<HTMLSpanElement>(null);
  const value = Number(amount);
  const valid = amount.trim() !== "" && value > 0;
  const quantity = quantityFor(unit, value);
  const result = valid ? preview(food, quantity) : null;
  const mealName = MEAL_LABEL[meal].toLowerCase();

  const log = useDiaryWrite<LogFoodsRequest, LogFoodsResult>({
    send: diaryApi.logFoods,
    describe: (logged) =>
      logged.items.some((item) => item.revision_changed)
        ? `Added ${food.name} to ${mealName}. Its values changed since the search.`
        : `Added ${food.name} to ${mealName}.`,
    onSuccess: onLogged,
  });

  useEffect(() => heading.current?.focus(), []);

  const step = (delta: number) => {
    const next = Math.max(0.5, Math.round(((Number(amount) || 0) + delta) * 2) / 2);
    setAmount(String(next));
  };

  return (
    <section aria-label="Selected food" className="selected-food">
      <div className="selected-food__head">
        <div className="selected-food__title">
          <span className="selected-food__name" ref={heading} tabIndex={-1}>
            {food.name}
          </span>
          <span className="small muted">{foodMeta(food)}</span>
        </div>
        {food.logged_before && <span className="pill pill--primary">Logged before</span>}
      </div>
      {food.quality_notes.length > 0 && (
        <p className="quality-note">
          <AlertIcon size={14} />
          {food.quality_notes.join(" · ")}
        </p>
      )}
      <div className="selected-food__picker">
        <div className="field">
          <label htmlFor={servingId}>Serving</label>
          <select
            id={servingId}
            className="input"
            value={unitKey(unit)}
            onChange={(event) => {
              const next = unitsFor(food).find((option) => unitKey(option) === event.target.value);
              if (!next) return;
              setUnit(next);
              setAmount(next.kind === "serving" ? "1" : "100");
            }}
          >
            {food.servings.map((serving) => (
              <option key={serving.serving_id} value={`serving:${serving.serving_id}`}>
                {servingText(serving)}
              </option>
            ))}
            <option value={food.basis === "mass" ? "grams" : "millilitres"}>
              {food.basis === "mass" ? "Grams" : "Millilitres"}
            </option>
          </select>
        </div>
        {unit.kind === "serving" ? (
          <div className="field">
            <span id={countLabelId} className="field__label">
              Count
            </span>
            <div className="stepper">
              <button
                type="button"
                aria-label="Fewer servings"
                onClick={() => step(-0.5)}
                disabled={value <= 0.5}
              >
                −
              </button>
              <input
                aria-labelledby={countLabelId}
                className="stepper__value"
                type="number"
                inputMode="decimal"
                min={0}
                max={50}
                step="any"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
              />
              <button
                type="button"
                aria-label="More servings"
                onClick={() => step(0.5)}
                disabled={value >= 50}
              >
                +
              </button>
            </div>
          </div>
        ) : (
          <div className="field">
            <label htmlFor={amountId}>{unit.kind === "grams" ? "Grams" : "Millilitres"}</label>
            <input
              id={amountId}
              className="input input--amount"
              type="number"
              inputMode="decimal"
              min={0}
              max={5000}
              step="any"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
            />
          </div>
        )}
      </div>
      {result && "nutrients" in result && result.nutrients ? (
        <dl className="nutrient-preview">
          {(["energy_kcal", "protein_g", "carbohydrate_g", "fat_g"] as const).map((key) => {
            const amountValue = result.nutrients[key];
            return (
              <div key={key}>
                <dt>
                  {key === "energy_kcal"
                    ? "Energy"
                    : key === "protein_g"
                      ? "Protein"
                      : key === "carbohydrate_g"
                        ? "Carbs"
                        : "Fat"}
                </dt>
                <dd>
                  {amountValue === null
                    ? "unknown"
                    : `${formatNutrient(key, amountValue, { fixed: true })} ${key === "energy_kcal" ? "kcal" : "g"}`}
                </dd>
              </div>
            );
          })}
        </dl>
      ) : (
        <ErrorMessage>
          {result && "error" in result ? result.error : valid ? null : "Enter an amount above 0."}
        </ErrorMessage>
      )}
      <button
        type="button"
        className="btn btn--primary btn--medium btn--block"
        disabled={!valid || (result !== null && "error" in result) || log.isPending}
        aria-busy={log.isPending}
        onClick={() =>
          log.run({
            date,
            meal,
            items: [
              {
                food_id: food.food_id,
                // The fingerprint, not source_revision: the server flags revision_changed against it.
                food_revision: food.food_revision,
                ...quantity,
              } as LogFoodsRequest["items"][number],
            ],
          })
        }
      >
        Add to {mealName}
      </button>
      <ErrorMessage>{log.isError && writeError(log.error)}</ErrorMessage>
    </section>
  );
}

interface ListedFood {
  food: Food;
  last?: Quantity;
}

function FoodList({
  items,
  date,
  meal,
  selectedId,
  onSelect,
  onLogged,
}: {
  items: ListedFood[];
  date: string;
  meal: Meal;
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  onLogged: (result: LogFoodsResult) => void;
}) {
  return (
    <ul className="food-list">
      {items.map(({ food, last }) => {
        if (food.food_id === selectedId) {
          return (
            <li key={food.food_id}>
              <SelectedFood food={food} last={last} date={date} meal={meal} onLogged={onLogged} />
            </li>
          );
        }
        const energy = rowEnergy(food);
        const firstServing = food.servings[0];
        return (
          <li key={food.food_id}>
            <button type="button" className="food-row" onClick={() => onSelect(food.food_id)}>
              <span className="food-row__text">
                <span className="food-row__name">{food.name}</span>
                <span className="small muted">
                  {[foodMeta(food), firstServing ? servingText(firstServing) : null]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {food.quality_notes.length > 0 && (
                  <span className="quality-note">
                    <AlertIcon size={14} />
                    {food.quality_notes.join(" · ")}
                  </span>
                )}
              </span>
              {energy && (
                <span className="food-row__kcal">
                  {energy.value}
                  <span className="small muted">
                    <span className="visually-hidden"> kcal</span> {energy.per}
                  </span>
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function useDebounced(value: string, delay = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

function QuickAddPanel({ date, meal, onDone }: { date: string; meal: Meal; onDone: () => void }) {
  const [label, setLabel] = useState("");
  const [energy, setEnergy] = useState("");
  const labelId = useId();
  const energyId = useId();
  const quickAdd = useDiaryWrite<QuickAddRequest, QuickAddResult>({
    send: diaryApi.quickAdd,
    describe: (_, body) => `Quick added ${body.label} to ${MEAL_LABEL[meal].toLowerCase()}.`,
    onSuccess: onDone,
  });
  const valid = label.trim() !== "" && energy.trim() !== "" && Number(energy) >= 0;
  return (
    <form
      className="card card--padded"
      aria-label="Quick add"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) quickAdd.run({ date, meal, label: label.trim(), energy_kcal: Number(energy) });
      }}
    >
      <div className="field">
        <label htmlFor={labelId}>Label *</label>
        <input
          id={labelId}
          className="input"
          maxLength={100}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor={energyId}>Energy, kcal *</label>
        <input
          id={energyId}
          className="input"
          type="number"
          inputMode="decimal"
          min={0}
          max={10000}
          step="any"
          value={energy}
          onChange={(event) => setEnergy(event.target.value)}
        />
      </div>
      <button type="submit" className="btn btn--primary btn--small" disabled={!valid || quickAdd.isPending}>
        Quick add
      </button>
      <ErrorMessage>{quickAdd.isError && writeError(quickAdd.error)}</ErrorMessage>
    </form>
  );
}

export function AddFoodPage({
  date,
  meal,
  tab: initialTab = "search",
  foodId,
}: {
  date: string;
  meal: Meal;
  tab?: FoodTab;
  foodId?: string;
}) {
  const mealName = MEAL_LABEL[meal].toLowerCase();
  usePageTitle(`Add to ${mealName}`);
  const navigate = useNavigate();
  const [tab, setTab] = useState<FoodTab>(initialTab);
  const [text, setText] = useState("");
  const [selectedId, setSelectedId] = useState(foodId);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const tabRefs = useRef(new Map<FoodTab, HTMLButtonElement>());
  const searchId = useId();
  const term = useDebounced(text.trim());

  const search = useQuery({ ...queries.foodSearch(term), enabled: tab === "search" && term.length >= 2 });
  const recent = useQuery({ ...queries.recentFoods, enabled: tab === "recent" });
  const frequent = useQuery({ ...queries.frequentFoods, enabled: tab === "frequent" });
  const mine = useQuery({ ...queries.myFoods, enabled: tab === "mine" });

  const backToDay = () => navigate({ to: "/diary/$date", params: { date } });

  const active = tab === "search" ? search : tab === "recent" ? recent : tab === "frequent" ? frequent : mine;
  const items: ListedFood[] =
    tab === "search"
      ? (search.data?.foods ?? []).map((food) => ({ food }))
      : tab === "recent"
        ? (recent.data?.foods ?? []).map((row) => ({ food: row.food, last: row.last_quantity }))
        : tab === "frequent"
          ? (frequent.data?.foods ?? []).map((row) => ({ food: row.food, last: row.last_quantity }))
          : (mine.data?.foods ?? []).map((food) => ({ food }));

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = TABS.findIndex((candidate) => candidate.id === tab);
    const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!offset) return;
    event.preventDefault();
    const next = TABS[(index + offset + TABS.length) % TABS.length] as (typeof TABS)[number];
    setTab(next.id);
    tabRefs.current.get(next.id)?.focus();
  };

  const emptyText =
    tab === "search"
      ? term.length < 2
        ? "Type at least 2 letters, or a barcode."
        : "No foods match. Try fewer words, or create the food."
      : tab === "mine"
        ? "You have no foods of your own yet."
        : "Nothing logged yet.";

  return (
    <div className="add-food">
      <header className="add-food__header">
        <div className="add-food__title">
          <Link to="/diary/$date" params={{ date }} className="icon-link" aria-label="Back to diary">
            <ChevronLeftIcon />
          </Link>
          <div>
            <h1>Add to {mealName}</h1>
            <span className="small muted">{formatDay(date)}</span>
          </div>
        </div>
        <div className="add-food__search field">
          <label htmlFor={searchId}>Search foods</label>
          <div className="search-input">
            <SearchIcon size={18} />
            <input
              id={searchId}
              type="search"
              value={text}
              placeholder="Name, brand or barcode"
              autoComplete="off"
              onChange={(event) => {
                setText(event.target.value);
                setTab("search");
              }}
            />
          </div>
        </div>
        <div role="tablist" aria-label="Food lists" className="tabs">
          {TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`tab-${id}`}
              aria-selected={tab === id}
              aria-controls="food-panel"
              tabIndex={tab === id ? 0 : -1}
              ref={(element) => {
                if (element) tabRefs.current.set(id, element);
              }}
              onClick={() => setTab(id)}
              onKeyDown={onTabKey}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      <main id="food-panel" role="tabpanel" aria-labelledby={`tab-${tab}`} className="add-food__main">
        {active.fetchStatus === "fetching" && <Loading label="Searching" />}
        {active.isError && <ErrorMessage>{describeError(active.error)}</ErrorMessage>}
        {active.isSuccess && (
          <p className="small muted" role="status">
            {items.length === 0
              ? emptyText
              : tab === "search"
                ? `${items.length} ${items.length === 1 ? "result" : "results"}. Pick the one that matches your label.`
                : `${items.length} ${items.length === 1 ? "food" : "foods"}.`}
          </p>
        )}
        {!active.isSuccess && tab === "search" && term.length < 2 && (
          <p className="small muted">{emptyText}</p>
        )}
        <FoodList
          items={items}
          date={date}
          meal={meal}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onLogged={backToDay}
        />
        <div className="add-food__other">
          <p className="text-14 muted">Not the right food?</p>
          <div className="button-grid">
            <button
              type="button"
              className="btn btn--small"
              aria-expanded={quickAddOpen}
              onClick={() => setQuickAddOpen((open) => !open)}
            >
              Quick add
            </button>
            <Link to="/foods/new" search={{ date, meal }} className="btn btn--small">
              Create a food
            </Link>
          </div>
          {quickAddOpen && <QuickAddPanel date={date} meal={meal} onDone={backToDay} />}
        </div>
      </main>
    </div>
  );
}
