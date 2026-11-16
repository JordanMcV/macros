import { Link, useNavigate } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { diaryApi } from "../api/diary.ts";
import type {
  Food,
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
  SelectedFood,
} from "../components/FoodBrowser.tsx";
import { ChevronLeftIcon, ChevronRightIcon } from "../components/icons.tsx";
import { Sheet } from "../components/Sheet.tsx";
import { ErrorMessage } from "../components/ui.tsx";
import { formatDay, formatKcal, MEAL_LABEL } from "../lib/diary.ts";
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

function LogFood({
  food,
  choice,
  date,
  meal,
  onLogged,
}: {
  food: Food;
  choice: Choice;
  date: string;
  meal: Meal;
  onLogged: () => void;
}) {
  const mealName = MEAL_LABEL[meal].toLowerCase();
  const energy = choice?.nutrients.energy_kcal;
  const log = useDiaryWrite<LogFoodsRequest, LogFoodsResult>({
    send: diaryApi.logFoods,
    describe: (logged) =>
      logged.items.some((item) => item.revision_changed)
        ? `Added ${food.name} to ${mealName}. Its values changed since the search.`
        : `Added ${food.name} to ${mealName}.`,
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
            ],
          });
        }}
      >
        Add to {mealName}
        {energy !== null && energy !== undefined && ` · ${formatKcal(energy)} kcal`}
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
          <SelectedFood food={food} last={last} barcodeMatch={barcodeMatch} onClose={onClose}>
            {(choice) => <LogFood food={food} choice={choice} date={date} meal={meal} onLogged={backToDay} />}
          </SelectedFood>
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
