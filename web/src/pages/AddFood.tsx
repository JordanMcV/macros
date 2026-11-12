import { Link, useNavigate } from "@tanstack/react-router";
import { useId, useState } from "react";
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
import { ErrorMessage } from "../components/ui.tsx";
import { formatDay, MEAL_LABEL } from "../lib/diary.ts";
import { usePageTitle } from "../lib/title.ts";
import { useDiaryWrite, writeError } from "../lib/writes.tsx";
import { SavedMealsPanel } from "./SavedMeals.tsx";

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
        className="btn btn--primary btn--large btn--block"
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
  const backToDay = () => navigate({ to: "/diary/$date", params: { date } });

  return (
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
      renderSelected={({ food, last, barcodeMatch }) => (
        <SelectedFood food={food} last={last} barcodeMatch={barcodeMatch}>
          {(choice) => <LogFood food={food} choice={choice} date={date} meal={meal} onLogged={backToDay} />}
        </SelectedFood>
      )}
      footer={(barcodeMiss) => {
        const quickAddButton = (
          <button
            type="button"
            className="group-row group-row--action"
            aria-expanded={quickAddOpen}
            onClick={() => setQuickAddOpen((open) => !open)}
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
            {quickAddOpen && <QuickAddPanel date={date} meal={meal} onDone={backToDay} />}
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
            {quickAddOpen && <QuickAddPanel date={date} meal={meal} onDone={backToDay} />}
          </section>
        );
      }}
    />
  );
}
