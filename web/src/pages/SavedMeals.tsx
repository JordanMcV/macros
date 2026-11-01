import { summarisePreview } from "@macros/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { diaryApi } from "../api/diary.ts";
import type {
  CreateSavedMealRequest,
  CreateSavedMealResult,
  Day,
  EditSavedMealRequest,
  Food,
  LogSavedMealRequest,
  LogSavedMealResult,
  Meal,
  SavedMeal,
  SavedMealItem,
} from "../api/diary-contract.ts";
import { isApiError } from "../api/http.ts";
import {
  type Choice,
  FOOD_TABS,
  FoodBrowser,
  NutrientGrid,
  SelectedFood,
  ServingFields,
  unitOf,
} from "../components/FoodBrowser.tsx";
import { AlertIcon, ChevronLeftIcon, CloseIcon, PlusIcon } from "../components/icons.tsx";
import { ErrorMessage, Loading } from "../components/ui.tsx";
import {
  describeQuantity,
  entryUnknowns,
  formatDay,
  formatKcal,
  MEAL_LABEL,
  MEAL_ORDER,
  newIdempotencyKey,
} from "../lib/diary.ts";
import { focusElement } from "../lib/focus.ts";
import { queries } from "../lib/queries.ts";
import {
  type DraftItem,
  defaultName,
  draftName,
  draftNutrients,
  draftOptions,
  draftRequestItem,
  draftUnavailable,
  draftValid,
  energyOf,
  foodDraft,
  itemsText,
  keepsItems,
  SAVED_MEAL_ITEM_LIMIT,
  SAVED_MEAL_NAME_LIMIT,
  savedDraft,
  savedMealError,
  summaryText,
  unknownItemsNote,
  unknownText,
} from "../lib/saved-meals.ts";
import { usePageTitle } from "../lib/title.ts";
import { useDiaryWrite, useToast } from "../lib/writes.tsx";

const UNAVAILABLE_TEXT = "This food is no longer in the food database, so it cannot be logged.";

// Answers that mean the saved meal changed elsewhere. The page reloads the saved meals.
const STALE_SAVED_MEAL = new Set([
  "version_conflict",
  "not_found",
  "item_not_found",
  "saved_meal_item_unavailable",
]);

function useInvalidateSavedMeals() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ["saved-meals"] });
}

function EnergyCell({ savedMeal }: { savedMeal: SavedMeal }) {
  const energy = energyOf(savedMeal.totals);
  return (
    <span className="food-row__kcal">
      {energy.atLeast && <span className="small muted">at least</span>}
      {energy.value}
      <span className="small muted">kcal</span>
    </span>
  );
}

// --- Add food: the Saved meals tab ---

function SavedMealRow({ savedMeal, onSelect }: { savedMeal: SavedMeal; onSelect: () => void }) {
  const unknown = unknownText(savedMeal.totals);
  const unavailable = savedMeal.totals.unavailable_items;
  return (
    <button type="button" className="food-row" onClick={onSelect}>
      <span className="food-row__text">
        <span className="food-row__name">{savedMeal.name}</span>
        <span className="small muted">{summaryText(savedMeal.totals)}</span>
        {unavailable > 0 ? (
          <span className="quality-note quality-note--danger">
            <AlertIcon size={14} />
            Cannot log: {itemsText(unavailable)} unavailable
          </span>
        ) : (
          unknown && (
            <span className="quality-note">
              <AlertIcon size={14} />
              {unknown}
            </span>
          )
        )}
      </span>
      <EnergyCell savedMeal={savedMeal} />
    </button>
  );
}

function ItemRow({ item, action }: { item: SavedMealItem; action?: ReactNode }) {
  const energy = item.nutrients?.energy_kcal ?? null;
  if (item.unavailable !== null) {
    return (
      <li className="saved-item saved-item--unavailable">
        <div className="saved-item__row">
          <span className="saved-item__text">
            <span>{item.food_label}</span>
            <span className="small muted">{describeQuantity(item)}</span>
          </span>
          <span className="pill pill--danger">Unavailable</span>
        </div>
        <p className="small saved-item__problem">{UNAVAILABLE_TEXT}</p>
        {action}
      </li>
    );
  }
  const details = [
    describeQuantity(item),
    item.nutrients ? entryUnknowns({ nutrients: item.nutrients }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li className="saved-item">
      <div className="saved-item__row">
        <span className="saved-item__text">
          <span>{item.food_label}</span>
          <span className="small muted">{details}</span>
        </span>
        <span>
          {energy === null ? "?" : formatKcal(energy)}
          <span className="visually-hidden"> kcal</span>
        </span>
      </div>
    </li>
  );
}

function SelectedSavedMeal({
  savedMeal,
  date,
  meal,
  onLogged,
}: {
  savedMeal: SavedMeal;
  date: string;
  meal: Meal;
  onLogged: () => void;
}) {
  const [diaryMeal, setDiaryMeal] = useState<Meal>(meal);
  const mealId = useId();
  const hintId = useId();
  const heading = useRef<HTMLSpanElement>(null);
  const invalidate = useInvalidateSavedMeals();
  const unavailable = savedMeal.items.filter((item) => item.unavailable !== null);
  const note = unknownItemsNote(
    savedMeal.items.map((item) => ({ name: item.food_label, nutrients: item.nutrients })),
  );

  useEffect(() => heading.current?.focus(), []);

  const log = useDiaryWrite<LogSavedMealRequest, LogSavedMealResult>({
    send: diaryApi.logSavedMeal,
    describe: (result) => {
      const changed = result.changed_items.length;
      const base = `Logged ${savedMeal.name}, ${itemsText(result.items.length)}.`;
      return changed === 0
        ? base
        : `${base} ${changed === 1 ? "1 food" : `${changed} foods`} changed since you saved it, so the entries use the new values.`;
    },
    onSuccess: onLogged,
    onError: (error) => {
      if (isApiError(error) && STALE_SAVED_MEAL.has(error.code)) void invalidate();
    },
  });

  return (
    <section aria-label="Selected saved meal" className="selected-food">
      <div className="selected-food__head">
        <div className="selected-food__title">
          <span className="selected-food__name" ref={heading} tabIndex={-1}>
            {savedMeal.name}
          </span>
          <span className="small muted">{itemsText(savedMeal.items.length)}</span>
        </div>
        <Link
          to="/foods/saved-meals/$id"
          params={{ id: savedMeal.saved_meal_id }}
          search={{ date, meal: diaryMeal }}
          className="text-link"
          aria-label={`Edit ${savedMeal.name}`}
        >
          Edit
        </Link>
      </div>
      <ul aria-label="Items" className="saved-items">
        {savedMeal.items.map((item) => (
          <ItemRow
            key={item.item_id}
            item={item}
            action={
              <Link
                to="/foods/saved-meals/$id"
                params={{ id: savedMeal.saved_meal_id }}
                search={{ date, meal: diaryMeal, replace: item.item_id }}
                className="btn btn--small saved-item__action"
                aria-label={`Replace ${item.food_label}`}
              >
                Replace item
              </Link>
            }
          />
        ))}
      </ul>
      <NutrientGrid totals={savedMeal.totals} label="Totals" />
      {unavailable.length > 0 ? (
        <p className="notice notice--danger notice--small">
          <AlertIcon size={16} />
          <span>
            You cannot log this saved meal until you replace{" "}
            {unavailable.map((item) => item.food_label).join(" and ")}. The totals leave{" "}
            {unavailable.length === 1 ? "that item" : "those items"} out.
          </span>
        </p>
      ) : (
        note && (
          <p className="notice notice--warning notice--small">
            <AlertIcon size={16} />
            <span>{note}</span>
          </p>
        )
      )}
      <div className="field">
        <label htmlFor={mealId}>Diary meal</label>
        <select
          id={mealId}
          className="input"
          value={diaryMeal}
          onChange={(event) => setDiaryMeal(event.target.value as Meal)}
        >
          {MEAL_ORDER.map((option) => (
            <option key={option} value={option}>
              {MEAL_LABEL[option]}
            </option>
          ))}
        </select>
      </div>
      <p className="small muted">
        Logs with current food data. If a food changed since you saved this meal, its entry uses the new
        values.
      </p>
      <button
        type="button"
        className="btn btn--primary btn--medium btn--block"
        disabled={!savedMeal.loggable || log.isPending}
        aria-busy={log.isPending}
        aria-describedby={savedMeal.loggable ? undefined : hintId}
        onClick={() =>
          log.run({
            saved_meal_id: savedMeal.saved_meal_id,
            version: savedMeal.version,
            date,
            diary_meal: diaryMeal,
          })
        }
      >
        Log saved meal
      </button>
      {!savedMeal.loggable && (
        <span id={hintId} className="small muted center">
          Replace the unavailable item first.
        </span>
      )}
      <ErrorMessage>{log.isError && savedMealError(log.error)}</ErrorMessage>
    </section>
  );
}

export function SavedMealsPanel({
  date,
  meal,
  selectedId: initialId,
  onLogged,
}: {
  date: string;
  meal: Meal;
  selectedId?: string;
  onLogged: () => void;
}) {
  const savedMeals = useQuery(queries.savedMeals);
  const [selectedId, setSelectedId] = useState(initialId);
  const list = savedMeals.data ?? [];
  return (
    <>
      {list.length > 0 && (
        <div className="button-pair">
          <Link to="/foods/saved-meals/new" search={{ date, meal }} className="btn btn--small">
            <PlusIcon size={18} />
            Create saved meal
          </Link>
          <Link to="/foods" search={{ tab: "saved" }} className="btn btn--small">
            Manage
          </Link>
        </div>
      )}
      {savedMeals.isPending && <Loading />}
      {savedMeals.isError && <ErrorMessage>{savedMealError(savedMeals.error)}</ErrorMessage>}
      {savedMeals.isSuccess && list.length === 0 && (
        <section aria-labelledby="saved-empty" className="card card--padded">
          <h2 id="saved-empty">No saved meals yet</h2>
          <p className="text-14 muted">
            A saved meal is a group of foods you often eat together, like your usual breakfast. Pick it here
            to log all of its foods in one step.
          </p>
          <Link to="/foods/saved-meals/new" search={{ date, meal }} className="btn btn--primary btn--medium">
            <PlusIcon size={18} />
            Create saved meal
          </Link>
          <p className="small muted">
            You can also add a meal you already logged. In the diary, open the meal's menu and pick "Add to
            Saved meals".
          </p>
        </section>
      )}
      {list.length > 0 && (
        <>
          <p className="small muted" role="status">
            {list.length} saved {list.length === 1 ? "meal" : "meals"}. Totals use current food data.
          </p>
          <ul className="food-list">
            {list.map((savedMeal) => (
              <li key={savedMeal.saved_meal_id}>
                {savedMeal.saved_meal_id === selectedId ? (
                  <SelectedSavedMeal savedMeal={savedMeal} date={date} meal={meal} onLogged={onLogged} />
                ) : (
                  <SavedMealRow
                    savedMeal={savedMeal}
                    onSelect={() => setSelectedId(savedMeal.saved_meal_id)}
                  />
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

// --- My foods: the Saved meals tab ---

function DeleteConfirm({
  savedMeal,
  onDone,
  onDeleted,
}: {
  savedMeal: SavedMeal;
  onDone: () => void;
  onDeleted: () => void;
}) {
  const question = useRef<HTMLParagraphElement>(null);
  const questionId = useId();
  const invalidate = useInvalidateSavedMeals();
  const toast = useToast();
  useEffect(() => focusElement(question.current), []);
  const remove = useMutation({
    mutationFn: () => diaryApi.deleteSavedMeal(savedMeal.saved_meal_id, { version: savedMeal.version }),
    onSuccess: async () => {
      toast.show({ message: `Deleted ${savedMeal.name}.` }, toast.ticket());
      onDeleted();
      await invalidate();
    },
    onError: async (error) => {
      if (!isApiError(error) || error.status === 0 || STALE_SAVED_MEAL.has(error.code)) await invalidate();
    },
  });
  return (
    // biome-ignore lint/a11y/useSemanticElements: an inline confirmation, not a fieldset of form controls.
    <div role="group" aria-labelledby={questionId} className="meal-panel">
      <p className="text-14" id={questionId} ref={question}>
        Delete {savedMeal.name}? Entries you already logged from it stay in your diary. You cannot undo a
        delete.
      </p>
      <div className="button-row">
        <button
          type="button"
          className="btn btn--danger"
          disabled={remove.isPending}
          aria-busy={remove.isPending}
          onClick={() => remove.mutate()}
        >
          Delete saved meal
        </button>
        <button type="button" className="btn btn--small" onClick={onDone}>
          Cancel
        </button>
      </div>
      <ErrorMessage>{remove.isError && savedMealError(remove.error)}</ErrorMessage>
    </div>
  );
}

function ManagedSavedMeal({ savedMeal }: { savedMeal: SavedMeal }) {
  const [confirming, setConfirming] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const unavailable = savedMeal.totals.unavailable_items;
  const energy = energyOf(savedMeal.totals);
  const unknown = unknownText(savedMeal.totals);
  return (
    <li className="saved-meal-item">
      <div className="saved-meal-item__row">
        <span className="food-row__text">
          <span className="food-row__name">{savedMeal.name}</span>
          <span className="small muted">
            {itemsText(savedMeal.items.length)} ·{" "}
            {unavailable > 0 ? (
              <span className="danger-text">{itemsText(unavailable)} unavailable</span>
            ) : (
              [`${energy.atLeast ? "at least " : ""}${energy.value} kcal`, unknown?.toLowerCase()]
                .filter(Boolean)
                .join(" · ")
            )}
          </span>
        </span>
        {!confirming && (
          <>
            <Link
              to="/foods/saved-meals/$id"
              params={{ id: savedMeal.saved_meal_id }}
              className="btn btn--small"
              aria-label={`Edit ${savedMeal.name}`}
            >
              Edit
            </Link>
            <button
              type="button"
              ref={deleteButton}
              className="btn btn--danger-text"
              aria-label={`Delete ${savedMeal.name}`}
              onClick={() => setConfirming(true)}
            >
              Delete
            </button>
          </>
        )}
      </div>
      {confirming && (
        <DeleteConfirm
          savedMeal={savedMeal}
          onDone={() => {
            setConfirming(false);
            requestAnimationFrame(() => deleteButton.current?.focus());
          }}
          onDeleted={() => focusElement(document.querySelector<HTMLElement>("h1"))}
        />
      )}
    </li>
  );
}

export function SavedMealsManager() {
  const savedMeals = useQuery(queries.savedMeals);
  const list = savedMeals.data ?? [];
  return (
    <>
      <p className="text-14 muted">
        Groups of foods you log together in one step. Only you can see them. Totals use current food data.
      </p>
      {savedMeals.isPending && <Loading />}
      {savedMeals.isError && <ErrorMessage>{savedMealError(savedMeals.error)}</ErrorMessage>}
      {savedMeals.isSuccess && list.length === 0 && <p className="muted">You have no saved meals yet.</p>}
      {list.length > 0 && (
        <ul className="card list">
          {list.map((savedMeal) => (
            <ManagedSavedMeal key={savedMeal.saved_meal_id} savedMeal={savedMeal} />
          ))}
        </ul>
      )}
    </>
  );
}

// --- The saved meal editor: create and edit ---

interface Origin {
  date?: string;
  meal?: Meal;
}

const fromAddFood = (origin: Origin): origin is Required<Origin> => !!origin.date && !!origin.meal;

function ItemPicker({
  title,
  subtitle,
  actionLabel,
  pending,
  error,
  onBack,
  onPick,
}: {
  title: string;
  subtitle: string;
  actionLabel: string;
  pending?: boolean;
  error?: ReactNode;
  onBack: () => void;
  onPick: (food: Food, choice: NonNullable<Choice>) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => focusElement(heading.current), []);
  return (
    <FoodBrowser
      title={
        <>
          <button
            type="button"
            className="icon-link btn--transparent"
            aria-label="Back to the saved meal"
            onClick={onBack}
          >
            <ChevronLeftIcon />
          </button>
          <div>
            <h1 ref={heading}>{title}</h1>
            <span className="small muted">{subtitle}</span>
          </div>
        </>
      }
      tabs={FOOD_TABS}
      renderSelected={({ food, last }) => (
        <SelectedFood food={food} last={last}>
          {(choice) => (
            <>
              <button
                type="button"
                className="btn btn--primary btn--medium btn--block"
                disabled={!choice || pending}
                aria-busy={pending}
                onClick={() => choice && onPick(food, choice)}
              >
                {actionLabel}
              </button>
              <ErrorMessage>{error}</ErrorMessage>
            </>
          )}
        </SelectedFood>
      )}
    />
  );
}

function DraftRow({
  draft,
  onChange,
  onRemove,
  onReplace,
}: {
  draft: DraftItem;
  onChange: (draft: DraftItem) => void;
  onRemove: () => void;
  onReplace: () => void;
}) {
  const name = draftName(draft);
  const unavailable = draftUnavailable(draft);
  const nutrients = draftNutrients(draft);
  const energy = nutrients?.energy_kcal ?? null;
  const details = [
    draft.kind === "food" ? draft.food.brand : null,
    nutrients ? (energy === null ? "energy unknown" : `${formatKcal(energy)} kcal`) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const unknowns = nutrients ? entryUnknowns({ nutrients }) : null;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a group per item, so its repeated labels have a name.
    <li
      role="group"
      aria-label={name}
      className={unavailable ? "draft-item draft-item--unavailable" : "draft-item"}
    >
      <div className="draft-item__head">
        <span className="saved-item__text">
          <span className="food-row__name">{name}</span>
          {unavailable ? (
            <span className="small saved-item__problem">{UNAVAILABLE_TEXT}</span>
          ) : (
            <span className="small muted">
              {details}
              {unknowns && <span className="warning-text"> · {unknowns}</span>}
            </span>
          )}
        </span>
        <button
          type="button"
          className="btn btn--ghost btn--icon"
          aria-label={`Remove ${name}`}
          onClick={onRemove}
        >
          <CloseIcon />
        </button>
      </div>
      {unavailable ? (
        <button type="button" className="btn btn--small saved-item__action" onClick={onReplace}>
          Replace item
        </button>
      ) : (
        <ServingFields
          options={draftOptions(draft)}
          unit={draft.unit}
          amount={draft.amount}
          onChange={(unit, amount) => onChange({ ...draft, unit, amount })}
        />
      )}
    </li>
  );
}

type Picker = { mode: "add" } | { mode: "replace"; key: string };

function SavedMealEditor({
  savedMeal,
  origin,
  replace,
}: {
  savedMeal?: SavedMeal;
  origin: Origin;
  replace?: string;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const invalidate = useInvalidateSavedMeals();
  const [name, setName] = useState(savedMeal?.name ?? "");
  const [items, setItems] = useState<DraftItem[]>(() => savedMeal?.items.map(savedDraft) ?? []);
  const replacing = replace && items.some((draft) => draft.key === replace) ? replace : undefined;
  const [picker, setPicker] = useState<Picker | null>(replacing ? { mode: "replace", key: replacing } : null);
  const [conflict, setConflict] = useState(false);
  const nameId = useId();
  const itemsHeading = useRef<HTMLHeadingElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const title = savedMeal ? "Edit saved meal" : "New saved meal";
  const label = name.trim() || "the saved meal";
  const target = picker?.mode === "replace" ? items.find((draft) => draft.key === picker.key) : undefined;
  const pickerTitle = target ? `Replace ${draftName(target)}` : `Add item to ${label}`;
  usePageTitle(picker ? pickerTitle : title);

  const done = (saved: SavedMeal) => {
    if (fromAddFood(origin)) {
      void navigate({
        to: "/diary/$date/add",
        params: { date: origin.date },
        search: { meal: origin.meal, tab: "saved", saved_meal: saved.saved_meal_id },
      });
    } else {
      void navigate({ to: "/foods", search: { tab: "saved" } });
    }
  };
  const back = () => {
    if (fromAddFood(origin)) {
      void navigate({
        to: "/diary/$date/add",
        params: { date: origin.date },
        search: {
          meal: origin.meal,
          tab: "saved",
          ...(savedMeal ? { saved_meal: savedMeal.saved_meal_id } : {}),
        },
      });
    } else {
      void navigate({ to: "/foods", search: { tab: "saved" } });
    }
  };

  // One key per submit, kept for the automatic retry, so a lost response does not create two.
  const create = useMutation({
    retry: (failures, error) => failures < 1 && isApiError(error, 0),
    mutationFn: (body: CreateSavedMealRequest) => diaryApi.createSavedMeal(body),
    onSuccess: async (result: CreateSavedMealResult) => {
      await invalidate();
      done(result.saved_meal);
    },
  });
  // The version guards an edit, so a repeat answers version_conflict instead of applying twice.
  const edit = useMutation({
    mutationFn: (body: EditSavedMealRequest) =>
      diaryApi.editSavedMeal((savedMeal as SavedMeal).saved_meal_id, body),
    onSuccess: async (result) => {
      queryClient.setQueryData(queries.savedMeal(result.saved_meal_id).queryKey, result);
      await invalidate();
      done(result);
    },
    onError: (error) => {
      if (isApiError(error, 409) && error.code === "version_conflict") setConflict(true);
    },
  });
  const save = savedMeal ? edit : create;

  const trimmed = name.trim();
  const itemsChanged = !savedMeal || !keepsItems(items, savedMeal.items);
  const nameChanged = !savedMeal || trimmed !== savedMeal.name;
  const hasUnavailable = items.some(draftUnavailable);
  const invalid = items.some((draft) => !draftUnavailable(draft) && !draftValid(draft));
  const canSave =
    trimmed !== "" &&
    items.length > 0 &&
    !hasUnavailable &&
    !invalid &&
    !conflict &&
    (nameChanged || itemsChanged) &&
    !save.isPending;

  const submit = (drafts = items, options?: { onError: (error: unknown) => void }) => {
    const body = drafts.map(draftRequestItem);
    if (savedMeal) {
      edit.mutate(
        {
          version: savedMeal.version,
          ...(trimmed !== savedMeal.name ? { name: trimmed } : {}),
          ...(drafts !== items || itemsChanged ? { items: body } : {}),
        },
        options,
      );
    } else {
      create.mutate({
        idempotency_key: newIdempotencyKey(),
        name: trimmed,
        items: body.map(({ item_id: _, ...item }) => item) as CreateSavedMealRequest["items"],
      });
    }
  };

  // The editor renders again after the picker closes, so its elements exist only on the next frame.
  const closePicker = (focus: "items" | "add") => {
    setPicker(null);
    requestAnimationFrame(() => focusElement(focus === "items" ? itemsHeading.current : addButton.current));
  };

  if (picker) {
    // Replace item from Add food saves at once, then goes back with the saved meal selected.
    const saveAtOnce = picker.mode === "replace" && picker.key === replacing && fromAddFood(origin);
    return (
      <ItemPicker
        title={pickerTitle}
        subtitle={
          target ? `In ${label} · nothing goes in your diary` : "Saved meal · nothing goes in your diary"
        }
        actionLabel={target ? "Replace item" : "Add to saved meal"}
        pending={edit.isPending}
        error={saveAtOnce && edit.isError ? savedMealError(edit.error) : null}
        onBack={() => (saveAtOnce ? back() : closePicker(target ? "items" : "add"))}
        onPick={(food, choice) => {
          const start = unitOf(choice.quantity);
          const picked = foodDraft(food, start.unit, start.amount);
          const next = target
            ? items.map((draft) => (draft.key === target.key ? picked : draft))
            : [...items, picked];
          if (saveAtOnce) {
            submit(next, {
              // Here the user has no Reload: the page reads the saved meal again and reopens the picker.
              onError: (error) => {
                if (isApiError(error) && STALE_SAVED_MEAL.has(error.code)) void invalidate();
              },
            });
            return;
          }
          setItems(next);
          closePicker("items");
        }}
      />
    );
  }

  const totals = summarisePreview(items.map(draftNutrients));
  const note = unknownItemsNote(
    items
      .filter((draft) => !draftUnavailable(draft))
      .map((draft) => ({ name: draftName(draft), nutrients: draftNutrients(draft) })),
  );

  return (
    <div className="add-food">
      <header className="add-food__header add-food__header--plain">
        <div className="add-food__title">
          <button
            type="button"
            className="icon-link btn--transparent"
            aria-label={fromAddFood(origin) ? "Back to Add food" : "Back to saved meals"}
            onClick={back}
          >
            <ChevronLeftIcon />
          </button>
          <div>
            <h1>{title}</h1>
            <span className="small muted">
              {savedMeal
                ? savedMeal.name
                : fromAddFood(origin)
                  ? `From Add to ${MEAL_LABEL[origin.meal].toLowerCase()} · ${formatDay(origin.date)}`
                  : "Foods you log together in one step"}
            </span>
          </div>
        </div>
      </header>
      <main className="add-food__main">
        <form
          className="stack stack--12"
          aria-label={title}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) submit();
          }}
        >
          <div className="card card--padded">
            <div className="field">
              <label htmlFor={nameId}>Name</label>
              <input
                id={nameId}
                className="input"
                maxLength={SAVED_MEAL_NAME_LIMIT}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
          </div>

          <section aria-labelledby={`${nameId}-items`} className="card">
            <div className="card__title card__title--row">
              <h2 id={`${nameId}-items`} ref={itemsHeading} tabIndex={-1}>
                Items
              </h2>
              <span className="small muted">
                {items.length} of {SAVED_MEAL_ITEM_LIMIT}
              </span>
            </div>
            {items.length === 0 && <p className="card__empty">Add the foods you eat together.</p>}
            <ul className="list">
              {items.map((draft) => (
                <DraftRow
                  key={draft.key}
                  draft={draft}
                  onChange={(next) =>
                    setItems((current) => current.map((item) => (item.key === draft.key ? next : item)))
                  }
                  onRemove={() => {
                    setItems((current) => current.filter((item) => item.key !== draft.key));
                    requestAnimationFrame(() => focusElement(itemsHeading.current));
                  }}
                  onReplace={() => setPicker({ mode: "replace", key: draft.key })}
                />
              ))}
            </ul>
            <button
              type="button"
              ref={addButton}
              className="add-item"
              disabled={items.length >= SAVED_MEAL_ITEM_LIMIT}
              onClick={() => setPicker({ mode: "add" })}
            >
              <PlusIcon size={18} />
              Add item
            </button>
          </section>

          <section aria-label="Totals" className="card card--padded">
            <NutrientGrid totals={totals} />
            <span className="small muted">Totals use current food data.{note ? ` ${note}` : ""}</span>
            {conflict && (
              <div role="alert" className="conflict">
                <p className="conflict__text">
                  <AlertIcon size={16} />
                  <span>
                    <strong>Not saved.</strong> This saved meal changed in another tab. Reload to see the
                    latest version, then make your change again.
                  </span>
                </p>
                <button
                  type="button"
                  className="btn btn--small"
                  onClick={() =>
                    queryClient.invalidateQueries({
                      queryKey: queries.savedMeal((savedMeal as SavedMeal).saved_meal_id).queryKey,
                    })
                  }
                >
                  Reload
                </button>
              </div>
            )}
            <button
              type="submit"
              className="btn btn--primary btn--medium btn--block"
              disabled={!canSave}
              aria-busy={save.isPending}
            >
              Save
            </button>
            {hasUnavailable && (
              <span className="small muted">Replace or remove the unavailable item first.</span>
            )}
            {!conflict && <ErrorMessage>{save.isError && savedMealError(save.error)}</ErrorMessage>}
            {fromAddFood(origin) && trimmed && (
              <span className="small muted">
                After you save, you go back to Add to {MEAL_LABEL[origin.meal].toLowerCase()} with {trimmed}{" "}
                selected.
              </span>
            )}
          </section>
        </form>
      </main>
    </div>
  );
}

export function SavedMealEditorPage({
  id,
  date,
  meal,
  replace,
}: {
  id?: string;
  date?: string;
  meal?: Meal;
  replace?: string;
}) {
  const savedMeal = useQuery({ ...queries.savedMeal(id ?? ""), enabled: id !== undefined });
  const origin = { date, meal };
  if (id === undefined) return <SavedMealEditor origin={origin} />;
  if (savedMeal.data) {
    return (
      <SavedMealEditor
        key={savedMeal.data.version}
        savedMeal={savedMeal.data}
        origin={origin}
        replace={replace}
      />
    );
  }
  return (
    <main className="app-main">
      <h1>Edit saved meal</h1>
      {savedMeal.isPending && <Loading />}
      {savedMeal.isError && <ErrorMessage>{savedMealError(savedMeal.error)}</ErrorMessage>}
      <Link to="/foods" search={{ tab: "saved" }}>
        Back to saved meals
      </Link>
    </main>
  );
}

// --- Diary: Add <diary meal> to Saved meals ---

function useSheetFocus(onClose: () => void) {
  const sheet = useRef<HTMLElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "Tab" || !sheet.current) return;
    // Focus stays in the sheet while it is open.
    const focusable = [
      ...sheet.current.querySelectorAll<HTMLElement>("button:not(:disabled), input, a[href], select"),
    ];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };
  return { sheet, onKeyDown };
}

export function AddToSavedMealsSheet({ day, meal, onClose }: { day: Day; meal: Meal; onClose: () => void }) {
  const mealName = MEAL_LABEL[meal];
  const entries = day.meals[meal].entries;
  const foods = entries.filter((entry) => entry.food_id !== null && entry.quantity !== null);
  const quickAdds = entries.filter((entry) => !(entry.food_id !== null && entry.quantity !== null));
  const [name, setName] = useState(defaultName(meal, day.date));
  const titleId = useId();
  const nameId = useId();
  const first = useRef<HTMLInputElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const invalidate = useInvalidateSavedMeals();
  const { sheet, onKeyDown } = useSheetFocus(onClose);
  const state = foods.length === 0 ? "no-foods" : foods.length > SAVED_MEAL_ITEM_LIMIT ? "too-many" : "ready";

  useEffect(() => {
    if (state === "ready") first.current?.focus();
    else focusElement(alert.current);
  }, [state]);

  const create = useDiaryWrite<CreateSavedMealRequest, CreateSavedMealResult>({
    send: diaryApi.createSavedMeal,
    describe: (result) => `Added ${result.saved_meal.name} to Saved meals.`,
    undoable: false,
    onSuccess: () => {
      void invalidate();
      onClose();
    },
  });

  const totals = summarisePreview(foods.map((entry) => entry.nutrients));
  const quickAddText = quickAdds
    .map((entry) => {
      const energy = entry.nutrients.energy_kcal;
      return energy === null ? entry.food_label : `${entry.food_label}, ${formatKcal(energy)} kcal`;
    })
    .join("; ");

  return createPortal(
    <div className="sheet-layer">
      <div className="sheet-backdrop" aria-hidden="true" onClick={onClose} />
      <section
        ref={sheet}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="sheet"
        onKeyDown={onKeyDown}
      >
        <div className="sheet__head">
          <div className="sheet__title">
            <h2 id={titleId}>Add {mealName.toLowerCase()} to Saved meals</h2>
            <span className="small muted">
              {formatDay(day.date)}
              {state !== "no-foods" && ` · ${foods.length} ${foods.length === 1 ? "food" : "foods"}`}
            </span>
          </div>
          <button type="button" className="btn btn--ghost btn--icon" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>

        {state === "ready" ? (
          <form
            className="stack stack--12"
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim() && !create.isPending) {
                create.run({ name: name.trim(), from_date: day.date, diary_meal: meal });
              }
            }}
          >
            <div className="field">
              <label htmlFor={nameId}>Name</label>
              <input
                id={nameId}
                ref={first}
                className="input"
                maxLength={SAVED_MEAL_NAME_LIMIT}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <ul aria-label="Items to save" className="saved-items">
              {foods.map((entry) => (
                <li key={entry.entry_id} className="saved-item">
                  <div className="saved-item__row">
                    <span className="saved-item__text">
                      <span>{entry.food_label}</span>
                      <span className="small muted">{describeQuantity(entry)}</span>
                    </span>
                    <span>
                      {entry.nutrients.energy_kcal === null ? "?" : formatKcal(entry.nutrients.energy_kcal)}
                      <span className="visually-hidden"> kcal</span>
                    </span>
                  </div>
                </li>
              ))}
            </ul>
            <NutrientGrid totals={totals} label="Totals" />
            {quickAdds.length > 0 && (
              <p className="notice notice--warning notice--small">
                <AlertIcon size={16} />
                <span>
                  Left out{" "}
                  {quickAdds.length === 1 ? "1 quick-add entry" : `${quickAdds.length} quick-add entries`}:{" "}
                  {quickAddText}. A saved meal holds foods only.
                </span>
              </p>
            )}
            <div className="button-pair button-pair--even">
              <button type="button" className="btn btn--medium" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn--primary btn--medium"
                disabled={!name.trim() || create.isPending}
                aria-busy={create.isPending}
              >
                Add to Saved meals
              </button>
            </div>
            <ErrorMessage>{create.isError && savedMealError(create.error)}</ErrorMessage>
          </form>
        ) : (
          <>
            <p ref={alert} role="alert" className="notice notice--danger">
              <AlertIcon size={16} />
              <span>
                {state === "no-foods"
                  ? `There is nothing to save. ${mealName} has no food entries, and a saved meal holds foods only.`
                  : `${mealName} has ${foods.length} foods. A saved meal holds at most ${SAVED_MEAL_ITEM_LIMIT}, so you cannot save this one as it is.`}
              </span>
            </p>
            {state === "no-foods" && quickAdds.length > 0 && (
              <div className="stack stack--10">
                <span className="text-14 strong">Left out</span>
                <ul className="saved-items">
                  {quickAdds.map((entry) => (
                    <li key={entry.entry_id} className="saved-item">
                      <div className="saved-item__row">
                        <span className="saved-item__text">
                          <span>{entry.food_label}</span>
                          <span className="small muted">Quick add</span>
                        </span>
                        <span>
                          {entry.nutrients.energy_kcal === null
                            ? "?"
                            : formatKcal(entry.nutrients.energy_kcal)}
                          <span className="visually-hidden"> kcal</span>
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <p className="small muted">
              {state === "no-foods"
                ? "To log this meal again in one step, create a saved meal and pick its foods."
                : `Create a saved meal and pick up to ${SAVED_MEAL_ITEM_LIMIT} foods, or split the ${mealName.toLowerCase()} over two saved meals.`}
            </p>
            <div className="button-pair button-pair--even">
              <button type="button" className="btn btn--medium" onClick={onClose}>
                Close
              </button>
              <Link
                to="/foods/saved-meals/new"
                search={{ date: day.date, meal }}
                className="btn btn--primary btn--medium"
              >
                Create saved meal
              </Link>
            </div>
          </>
        )}
      </section>
    </div>,
    document.body,
  );
}
