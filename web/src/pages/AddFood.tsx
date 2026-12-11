import { type Quantity, roundNutrient, roundQuantity } from "@macros/shared";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { diaryApi } from "../api/diary.ts";
import type {
  Food,
  FoodPairings,
  LogFoodsRequest,
  LogFoodsResult,
  Meal,
  QuickAddRequest,
  QuickAddResult,
} from "../api/diary-contract.ts";
import {
  type Choice,
  FOOD_TABS,
  FoodBrowser,
  type FoodTab,
  preview,
  SelectedFood,
} from "../components/FoodBrowser.tsx";
import { ChevronLeftIcon, ChevronRightIcon } from "../components/icons.tsx";
import { Sheet } from "../components/Sheet.tsx";
import { ErrorMessage } from "../components/ui.tsx";
import { formatDay, formatKcal, MEAL_LABEL, quantityParts, servingText } from "../lib/diary.ts";
import { queries } from "../lib/queries.ts";
import { usePageTitle } from "../lib/title.ts";
import { useDiaryWrite, writeError } from "../lib/writes.tsx";
import { SavedMealsPanel } from "./SavedMeals.tsx";

function QuickAddSheet({
  date,
  meal,
  onClose,
  onDone,
}: {
  date: string;
  meal: Meal;
  onClose: () => void;
  onDone: () => void;
}) {
  const [label, setLabel] = useState("");
  const [energy, setEnergy] = useState("");
  const formId = useId();
  const labelId = useId();
  const energyId = useId();
  const mealName = MEAL_LABEL[meal].toLowerCase();
  const quickAdd = useDiaryWrite<QuickAddRequest, QuickAddResult>({
    send: diaryApi.quickAdd,
    describe: (_, body) => `Quick added ${body.label} to ${mealName}.`,
    onSuccess: onDone,
  });
  const valid = label.trim() !== "" && energy.trim() !== "" && Number(energy) >= 0;
  return (
    <Sheet
      title="Quick add"
      onClose={onClose}
      footer={
        <>
          <button
            type="submit"
            form={formId}
            className="btn btn--primary btn--medium btn--block"
            disabled={!valid || quickAdd.isPending}
            aria-busy={quickAdd.isPending}
          >
            Quick add to {mealName}
          </button>
          <ErrorMessage>{quickAdd.isError && writeError(quickAdd.error)}</ErrorMessage>
        </>
      }
    >
      <form
        id={formId}
        className="group"
        aria-label="Quick add"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) quickAdd.run({ date, meal, label: label.trim(), energy_kcal: Number(energy) });
        }}
      >
        <div className="group-row">
          <label htmlFor={labelId} className="row-label">
            Label
          </label>
          <input
            id={labelId}
            className="row-input"
            maxLength={100}
            required
            value={label}
            onChange={(event) => setLabel(event.target.value)}
          />
        </div>
        <div className="group-row">
          <label htmlFor={energyId} className="row-label">
            Energy
          </label>
          <input
            id={energyId}
            className="row-input figure"
            type="number"
            inputMode="decimal"
            min={0}
            max={10000}
            step="any"
            required
            aria-describedby={`${energyId}-unit`}
            value={energy}
            onChange={(event) => setEnergy(event.target.value)}
          />
          <span id={`${energyId}-unit`} className="muted">
            kcal
          </span>
        </div>
      </form>
    </Sheet>
  );
}

type Paired = FoodPairings["foods"][number];

// "200 ml", "1 slice (40 g)", "2 × 1 slice (40 g)": the usual amount of a paired food.
function pairedAmount({ food, last_quantity }: Paired) {
  const parts = quantityParts(last_quantity);
  if (parts.kind === "grams") return `${roundQuantity(parts.value)} g`;
  if (parts.kind === "millilitres") return `${roundQuantity(parts.value)} ml`;
  const serving = food.servings.find((candidate) => candidate.serving_id === parts.servingId);
  const label = serving ? servingText(serving) : "serving";
  return parts.count === 1 ? label : `${roundQuantity(parts.count)} × ${label}`;
}

function pairedEnergy({ food, last_quantity }: Paired) {
  const result = preview(food, last_quantity);
  const energy = "nutrients" in result ? result.nutrients?.energy_kcal : null;
  return energy === null || energy === undefined ? null : roundNutrient("energy_kcal", energy);
}

// Foods often logged in the same meal as this one. A hint: nothing shows while it loads or fails.
function PairedFoods({
  pairings,
  ticked,
  onToggle,
}: {
  pairings: FoodPairings;
  ticked: ReadonlySet<string>;
  onToggle: (foodId: string) => void;
}) {
  const headingId = useId();
  return (
    <section className="paired-foods" aria-labelledby={headingId}>
      <h2 id={headingId} className="paired-foods__title">
        Often eaten with this
      </h2>
      <ul className="group">
        {pairings.foods.map((paired) => {
          const energy = pairedEnergy(paired);
          const id = paired.food.food_id;
          return (
            <li key={id}>
              <label className="food-row paired-foods__row">
                <input
                  type="checkbox"
                  className="paired-foods__tick"
                  checked={ticked.has(id)}
                  onChange={() => onToggle(id)}
                />
                <span className="food-row__text">
                  <span className="food-row__name">{paired.food.name}</span>
                  <span className="group-row__sub">
                    {pairedAmount(paired)} · {paired.times_paired} of your last {pairings.slots} times
                  </span>
                </span>
                {energy !== null && <span className="food-row__kcal figure">{formatKcal(energy)} kcal</span>}
              </label>
            </li>
          );
        })}
      </ul>
      <p className="paired-foods__note">Tick to add with the usual amount.</p>
    </section>
  );
}

// The food sheet for logging: the food, the foods often eaten with it, and one Add for all of them.
function LogFoodSheet({
  food,
  last,
  barcodeMatch,
  date,
  meal,
  onClose,
  onLogged,
}: {
  food: Food;
  last?: Quantity;
  barcodeMatch?: boolean;
  date: string;
  meal: Meal;
  onClose: () => void;
  onLogged: () => void;
}) {
  const pairings = useQuery(queries.foodPairings(food.food_id, date, meal));
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const shown = pairings.data && pairings.data.foods.length > 0 ? pairings.data : null;
  const extras = shown ? shown.foods.filter((paired) => ticked.has(paired.food.food_id)) : [];
  return (
    <SelectedFood
      food={food}
      last={last}
      barcodeMatch={barcodeMatch}
      onClose={onClose}
      below={
        shown && (
          <PairedFoods
            pairings={shown}
            ticked={ticked}
            onToggle={(id) =>
              setTicked((current) => {
                const next = new Set(current);
                if (!next.delete(id)) next.add(id);
                return next;
              })
            }
          />
        )
      }
    >
      {(choice) => (
        <LogFood food={food} choice={choice} extras={extras} date={date} meal={meal} onLogged={onLogged} />
      )}
    </SelectedFood>
  );
}

function LogFood({
  food,
  choice,
  extras,
  date,
  meal,
  onLogged,
}: {
  food: Food;
  choice: Choice;
  extras: readonly Paired[];
  date: string;
  meal: Meal;
  onLogged: () => void;
}) {
  const mealName = MEAL_LABEL[meal].toLowerCase();
  const mainEnergy = choice?.nutrients.energy_kcal;
  const extraEnergy = extras.map(pairedEnergy);
  // The total only when every food's energy is known.
  const energy =
    mainEnergy === null || mainEnergy === undefined || extraEnergy.some((value) => value === null)
      ? null
      : extraEnergy.reduce<number>((sum, value) => sum + (value ?? 0), mainEnergy);
  const count = extras.length + 1;
  const log = useDiaryWrite<LogFoodsRequest, LogFoodsResult>({
    send: diaryApi.logFoods,
    describe: (logged) =>
      logged.items.some((item) => item.revision_changed)
        ? `Added ${count === 1 ? food.name : `${count} foods`} to ${mealName}. ${count === 1 ? "Its" : "Some"} values changed since the search.`
        : `Added ${count === 1 ? food.name : `${count} foods`} to ${mealName}.`,
    onSuccess: onLogged,
  });
  return (
    <>
      <button
        type="button"
        className="btn btn--primary btn--medium btn--block"
        disabled={!choice || log.isPending}
        aria-busy={log.isPending}
        onClick={() => {
          if (!choice) return;
          log.run({
            date,
            meal,
            items: [
              {
                food_id: food.food_id,
                // The fingerprint, not source_revision: the server flags revision_changed against it.
                food_revision: food.food_revision,
                ...choice.quantity,
              } as LogFoodsRequest["items"][number],
              ...extras.map(
                (paired) =>
                  ({
                    food_id: paired.food.food_id,
                    food_revision: paired.food.food_revision,
                    ...paired.last_quantity,
                  }) as LogFoodsRequest["items"][number],
              ),
            ],
          });
        }}
      >
        {count === 1 ? `Add to ${mealName}` : `Add ${count} foods to ${mealName}`}
        {energy !== null && ` · ${formatKcal(energy)} kcal`}
      </button>
      <ErrorMessage>{log.isError && writeError(log.error)}</ErrorMessage>
    </>
  );
}

export type AddFoodTab = FoodTab | "saved";

// "Meals", not "Saved meals": five segments share the width of a phone.
const TABS: { id: AddFoodTab; label: string }[] = [...FOOD_TABS, { id: "saved", label: "Meals" }];

export function AddFoodPage({
  date,
  meal,
  tab = "search",
  foodId,
  savedMealId,
}: {
  date: string;
  meal: Meal;
  tab?: AddFoodTab;
  foodId?: string;
  savedMealId?: string;
}) {
  const mealName = MEAL_LABEL[meal].toLowerCase();
  usePageTitle(`Add to ${mealName}`);
  const navigate = useNavigate();
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const quickAddRef = useRef<HTMLButtonElement>(null);
  const backToDay = () => navigate({ to: "/diary/$date", params: { date } });

  return (
    <>
      <FoodBrowser<"saved">
        title={
          <>
            <Link to="/diary/$date" params={{ date }} className="nav-back" aria-label="Back to diary">
              <ChevronLeftIcon size={22} />
              Diary
            </Link>
            <div className="nav-title">
              <h1>Add to {mealName}</h1>
              <span className="nav-title__sub">{formatDay(date)}</span>
            </div>
          </>
        }
        tabs={TABS}
        initialTab={tab}
        foodId={foodId}
        panel={(_, filter) => (
          <SavedMealsPanel
            date={date}
            meal={meal}
            filter={filter}
            selectedId={savedMealId}
            onLogged={backToDay}
          />
        )}
        renderSelected={({ food, last, barcodeMatch }, onClose) => (
          <LogFoodSheet
            food={food}
            last={last}
            barcodeMatch={barcodeMatch}
            date={date}
            meal={meal}
            onClose={onClose}
            onLogged={backToDay}
          />
        )}
        footer={(barcodeMiss) => {
          const quickAddButton = (
            <button
              type="button"
              ref={quickAddRef}
              className="group-row group-row--action"
              aria-haspopup="dialog"
              onClick={() => setQuickAddOpen(true)}
            >
              <span className="group-row__text">Quick add</span>
              <ChevronRightIcon size={18} />
            </button>
          );
          return barcodeMiss ? (
            <div className="add-food__other">
              <Link
                to="/foods/new"
                search={{ date, meal, barcode: barcodeMiss }}
                className="btn btn--primary btn--medium btn--block"
              >
                Create a food
              </Link>
              <div className="group">{quickAddButton}</div>
            </div>
          ) : (
            <section className="section add-food__other" aria-label="Not the right food?">
              <div className="section__head">
                <h2 className="section-title">Not the right food?</h2>
              </div>
              <div className="group">
                {quickAddButton}
                <Link to="/foods/new" search={{ date, meal }} className="group-row group-row--action">
                  <span className="group-row__text">Create a food</span>
                  <ChevronRightIcon size={18} />
                </Link>
              </div>
            </section>
          );
        }}
      />
      {quickAddOpen && (
        <QuickAddSheet
          date={date}
          meal={meal}
          onClose={() => {
            setQuickAddOpen(false);
            requestAnimationFrame(() => quickAddRef.current?.focus());
          }}
          onDone={backToDay}
        />
      )}
    </>
  );
}
