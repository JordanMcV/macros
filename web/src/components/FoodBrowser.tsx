import { type Nutrients, type Quantity, resolveAmount, roundNutrient, scaleNutrients } from "@macros/shared";
import { useQuery } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { Food, PreviewTotals } from "../api/diary-contract.ts";
import { foodMeta, formatKcal, formatNutrient, servingText } from "../lib/diary.ts";
import { describeError } from "../lib/errors.ts";
import { queries } from "../lib/queries.ts";
import { BarcodeScanner } from "./BarcodeScanner.tsx";
import { AlertIcon, CloseIcon, ScanIcon, SearchIcon } from "./icons.tsx";
import { Sheet } from "./Sheet.tsx";
import { ErrorMessage, Loading } from "./ui.tsx";

export type FoodTab = "search" | "recent" | "frequent" | "mine";

export const FOOD_TABS: { id: FoodTab; label: string }[] = [
  { id: "search", label: "Search" },
  { id: "recent", label: "Recent" },
  { id: "frequent", label: "Frequent" },
  { id: "mine", label: "My foods" },
];

// A unit the picker offers: one of the food's servings, or its own basis unit.
export type Unit = { kind: "serving"; servingId: string } | { kind: "grams" } | { kind: "millilitres" };

export interface UnitOption {
  unit: Unit;
  label: string;
}

export const unitKey = (unit: Unit) => (unit.kind === "serving" ? `serving:${unit.servingId}` : unit.kind);

export const basisUnit = (basis: Food["basis"]): Unit =>
  basis === "mass" ? { kind: "grams" } : { kind: "millilitres" };

export const UNIT_LABEL = { grams: "Grams", millilitres: "Millilitres" } as const;

// What the picker and the preview need of a food: a search result, or a saved meal item's food.
export type FoodUnits = Pick<Food, "basis" | "servings">;

export function unitOptionsFor(food: FoodUnits): UnitOption[] {
  const servings = food.servings.map(
    (serving): UnitOption => ({
      unit: { kind: "serving", servingId: serving.serving_id },
      label: servingText(serving),
    }),
  );
  return [
    ...servings,
    { unit: basisUnit(food.basis), label: UNIT_LABEL[food.basis === "mass" ? "grams" : "millilitres"] },
  ];
}

export function quantityFor(unit: Unit, amount: number): Quantity {
  if (unit.kind === "serving") return { serving_id: unit.servingId, count: amount };
  return unit.kind === "grams" ? { grams: amount } : { millilitres: amount };
}

// The unit and amount of a quantity, as the picker holds them.
export function unitOf(quantity: Quantity): { unit: Unit; amount: number } {
  if ("serving_id" in quantity && quantity.serving_id !== undefined) {
    return { unit: { kind: "serving", servingId: quantity.serving_id }, amount: quantity.count };
  }
  if ("grams" in quantity && quantity.grams !== undefined)
    return { unit: { kind: "grams" }, amount: quantity.grams };
  return { unit: { kind: "millilitres" }, amount: (quantity as { millilitres: number }).millilitres };
}

function initialUnit(food: Food, last?: Quantity): { unit: Unit; amount: number } {
  if (last) {
    const start = unitOf(last);
    const offered = unitOptionsFor(food).some((option) => unitKey(option.unit) === unitKey(start.unit));
    if (offered) return start;
  }
  const first = food.servings[0];
  return first
    ? { unit: { kind: "serving", servingId: first.serving_id }, amount: 1 }
    : { unit: basisUnit(food.basis), amount: 100 };
}

// The same conversion and scaling the server runs, rounded with the shared display rules, so the
// preview matches the logged entry.
export function preview(food: FoodUnits & Pick<Food, "per_100">, quantity: Quantity) {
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

// The energy a result row shows, and the amount it is for: the first serving, else 100 g or ml.
function rowEnergy(food: Food) {
  const serving = food.servings[0];
  const per = serving ? preview(food, { serving_id: serving.serving_id, count: 1 }) : null;
  const energy = per && "nutrients" in per && per.nutrients ? per.nutrients.energy_kcal : null;
  if (serving && energy !== null && energy !== undefined) {
    return { value: formatKcal(roundNutrient("energy_kcal", energy)), amount: servingText(serving) };
  }
  const per100 = food.per_100.energy_kcal;
  return per100 === null
    ? null
    : { value: formatKcal(per100), amount: food.basis === "mass" ? "100 g" : "100 ml" };
}

const amountValid = (amount: string) => amount.trim() !== "" && Number(amount) > 0;

const UNIT_SUFFIX = { grams: "g", millilitres: "ml" } as const;

// A count of servings in half steps, from 0.5 to 50. Typed values may fall outside the steps.
export function CountStepper({
  label,
  value,
  invalid,
  onChange,
}: {
  label: string;
  value: string;
  invalid?: boolean;
  onChange: (value: string) => void;
}) {
  const labelId = useId();
  const count = Number(value);
  const step = (delta: number) => {
    const next = Math.max(0.5, Math.round(((count || 0) + delta) * 2) / 2);
    onChange(String(next));
  };

  return (
    <div className="field">
      <span id={labelId} className="field__label">
        {label}
      </span>
      <div className="stepper">
        <button type="button" aria-label="Fewer servings" onClick={() => step(-0.5)} disabled={count <= 0.5}>
          −
        </button>
        <input
          aria-labelledby={labelId}
          className="stepper__value"
          type="number"
          inputMode="decimal"
          min={0}
          max={50}
          step="any"
          value={value}
          aria-invalid={invalid}
          onChange={(event) => onChange(event.target.value)}
        />
        <button type="button" aria-label="More servings" onClick={() => step(0.5)} disabled={count >= 50}>
          +
        </button>
      </div>
    </div>
  );
}

// An amount in grams or millilitres, with the unit inside the field.
export function AmountField({
  unit,
  value,
  invalid,
  onChange,
}: {
  unit: "grams" | "millilitres";
  value: string;
  invalid?: boolean;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>
        Amount<span className="visually-hidden"> in {unit}</span>
      </label>
      <div className="amount-field">
        <input
          id={id}
          type="number"
          inputMode="decimal"
          min={0}
          max={5000}
          step="any"
          value={value}
          aria-invalid={invalid}
          onChange={(event) => onChange(event.target.value)}
        />
        <span aria-hidden="true">{UNIT_SUFFIX[unit]}</span>
      </div>
    </div>
  );
}

// The serving select, with the count stepper for a serving or the amount field for grams and
// millilitres. A new unit starts at 1 serving or 100 g or ml.
export function ServingFields({
  options,
  unit,
  amount,
  onChange,
}: {
  options: UnitOption[];
  unit: Unit;
  amount: string;
  onChange: (unit: Unit, amount: string) => void;
}) {
  const servingId = useId();

  return (
    <div className="selected-food__picker">
      <div className="field">
        <label htmlFor={servingId}>Serving</label>
        <select
          id={servingId}
          className="input"
          value={unitKey(unit)}
          onChange={(event) => {
            const next = options.find((option) => unitKey(option.unit) === event.target.value);
            if (next) onChange(next.unit, next.unit.kind === "serving" ? "1" : "100");
          }}
        >
          {options.map((option) => (
            <option key={unitKey(option.unit)} value={unitKey(option.unit)}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      {unit.kind === "serving" ? (
        <CountStepper label="Count" value={amount} onChange={(next) => onChange(unit, next)} />
      ) : (
        <AmountField unit={unit.kind} value={amount} onChange={(next) => onChange(unit, next)} />
      )}
    </div>
  );
}

const GRID_KEYS = ["energy_kcal", "protein_g", "carbohydrate_g", "fat_g"] as const;
const GRID_LABEL = { energy_kcal: "Energy", protein_g: "Protein", carbohydrate_g: "Carbs", fat_g: "Fat" };
const GRID_SWATCH = { energy_kcal: null, protein_g: "protein", carbohydrate_g: "carbs", fat_g: "fat" };
const unitText = (key: (typeof GRID_KEYS)[number]) => (key === "energy_kcal" ? "kcal" : "g");

// Energy and macros of one food, or the totals of a saved meal: "≥ 14.0 g" is a minimum.
export function NutrientGrid({
  nutrients,
  totals,
  label,
}: {
  nutrients?: Nutrients;
  totals?: PreviewTotals;
  label?: string;
}) {
  const text = (key: (typeof GRID_KEYS)[number]) => {
    if (nutrients) {
      const value = nutrients[key];
      return value === null ? "unknown" : `${formatNutrient(key, value, { fixed: true })} ${unitText(key)}`;
    }
    const total = totals?.nutrients[key];
    if (!total || total.kind === "unknown") return "unknown";
    const value = `${formatNutrient(key, total.value, { fixed: true })} ${unitText(key)}`;
    return total.kind === "at_least" ? `≥ ${value}` : value;
  };
  return (
    <dl className="nutrient-preview" aria-label={label}>
      {GRID_KEYS.map((key) => (
        <div key={key}>
          <dt>
            {GRID_SWATCH[key] && <span className={`swatch swatch--${GRID_SWATCH[key]}`} aria-hidden="true" />}
            {GRID_LABEL[key]}
          </dt>
          <dd className="figure">{text(key)}</dd>
        </div>
      ))}
    </dl>
  );
}

// The quantity the user chose, or null while it is not valid or cannot be converted.
export type Choice = { quantity: Quantity; nutrients: Nutrients } | null;

export function SelectedFood({
  food,
  last,
  barcodeMatch = false,
  onClose,
  below,
  children,
}: {
  food: Food;
  last?: Quantity;
  // The food was found by a scanned barcode.
  barcodeMatch?: boolean;
  onClose: () => void;
  // Shown under the nutrition, such as the foods often eaten with this one.
  below?: ReactNode;
  // The pinned action: it gets the quantity and nutrients, or null while the amount is not valid.
  children: (choice: Choice) => ReactNode;
}) {
  const start = initialUnit(food, last);
  const [unit, setUnit] = useState<Unit>(start.unit);
  const [amount, setAmount] = useState(String(start.amount));
  const valid = amountValid(amount);
  const quantity = quantityFor(unit, Number(amount));
  const result = valid ? preview(food, quantity) : null;
  const choice: Choice =
    result && "nutrients" in result && result.nutrients ? { quantity, nutrients: result.nutrients } : null;
  const meta = [foodMeta(food), barcodeMatch ? "Barcode match" : food.logged_before ? "Logged before" : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <Sheet title={food.name} subtitle={meta || undefined} onClose={onClose} footer={children(choice)}>
      <div className="group sheet__fields">
        <ServingFields
          options={unitOptionsFor(food)}
          unit={unit}
          amount={amount}
          onChange={(nextUnit, nextAmount) => {
            setUnit(nextUnit);
            setAmount(nextAmount);
          }}
        />
      </div>
      {choice ? (
        <div className="group group--padded">
          <NutrientGrid nutrients={choice.nutrients} />
        </div>
      ) : (
        <ErrorMessage>
          {result && "error" in result ? result.error : valid ? null : "Enter an amount above 0."}
        </ErrorMessage>
      )}
      {food.quality_notes.length > 0 && (
        <p className="quality-note sheet__note">
          <AlertIcon size={14} />
          {food.quality_notes.join(" · ")}
        </p>
      )}
      {below}
    </Sheet>
  );
}

export interface ListedFood {
  food: Food;
  last?: Quantity;
  barcodeMatch?: boolean;
}

function FoodList({
  items,
  onSelect,
  list,
}: {
  items: ListedFood[];
  onSelect: (id: string) => void;
  list: RefObject<HTMLUListElement | null>;
}) {
  return (
    <ul className="group food-list" ref={list}>
      {items.map((listed) => {
        const { food } = listed;
        const energy = rowEnergy(food);
        const firstServing = food.servings[0];
        return (
          <li key={food.food_id}>
            <button
              type="button"
              className="food-row"
              data-food-id={food.food_id}
              onClick={() => onSelect(food.food_id)}
            >
              <span className="food-row__text">
                <span className="food-row__name">{food.name}</span>
                <span className="group-row__sub">
                  {[foodMeta(food), energy?.amount ?? (firstServing ? servingText(firstServing) : null)]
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
              {energy && <span className="food-row__kcal figure">{energy.value} kcal</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// True when every word of the search text is in one of the fields, ignoring case.
export function matchesSearch(text: string, fields: (string | null | undefined)[]) {
  const haystack = fields.filter(Boolean).join(" ").toLowerCase();
  return text
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

const foodMatches = (text: string) => (listed: ListedFood) =>
  matchesSearch(text, [listed.food.name, listed.food.brand, listed.food.barcode]);

function useDebounced(value: string, delay = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

// A tab row that sizes to its labels and scrolls sideways on a narrow screen. The arrow keys move
// between tabs.
export function Tabs<T extends string>({
  label,
  tabs,
  selected,
  panelId,
  onSelect,
}: {
  label: string;
  tabs: readonly { id: T; label: string }[];
  selected: T;
  panelId: string;
  onSelect: (id: T) => void;
}) {
  const refs = useRef(new Map<T, HTMLButtonElement>());
  useEffect(() => {
    refs.current.get(selected)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected]);
  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = tabs.findIndex((candidate) => candidate.id === selected);
    const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!offset) return;
    event.preventDefault();
    const next = tabs[(index + offset + tabs.length) % tabs.length] as (typeof tabs)[number];
    onSelect(next.id);
    refs.current.get(next.id)?.focus();
  };
  return (
    <div role="tablist" aria-label={label} className="tabs">
      {tabs.map(({ id, label: text }) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={`tab-${id}`}
          aria-selected={selected === id}
          aria-controls={panelId}
          tabIndex={selected === id ? 0 : -1}
          ref={(element) => {
            if (element) refs.current.set(id, element);
          }}
          onClick={() => onSelect(id)}
          onKeyDown={onKey}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

// The search field and the food lists of Add food. A page adds its own title, the action of the
// selected food, and other tabs (`panel`, for a tab that is not a food list). The Search tab asks the
// server; the other tabs filter their own lists by the same text.
export function FoodBrowser<T extends string = never>({
  title,
  tabs,
  initialTab = "search",
  foodId,
  panel,
  renderSelected,
  footer,
  notice,
  onSelect,
}: {
  title: ReactNode;
  tabs: readonly { id: FoodTab | T; label: string }[];
  initialTab?: FoodTab | T;
  foodId?: string;
  panel?: (tab: T, filter: string) => ReactNode;
  // The sheet of the selected food. onClose closes it and returns focus to the food's row.
  renderSelected: (listed: ListedFood, onClose: () => void) => ReactNode;
  // Below the lists. A function also gets the scanned barcode when no food has it.
  footer?: ReactNode | ((barcodeMiss: string | undefined) => ReactNode);
  // Shown above the lists, whatever the tab.
  notice?: ReactNode;
  // Told the selected food's id when it changes, and on mount.
  onSelect?: (id: string | undefined) => void;
}) {
  const [tab, setTab] = useState<FoodTab | T>(initialTab);
  const [text, setText] = useState("");
  const [selectedId, setSelectedId] = useState(foodId);
  const [scanning, setScanning] = useState(false);
  // The barcode of the last scan, until the search text changes.
  const [scanned, setScanned] = useState<string>();
  const [scanCount, setScanCount] = useState(0);
  const searchId = useId();
  const input = useRef<HTMLInputElement>(null);
  const scanButton = useRef<HTMLButtonElement>(null);
  const filter = text.trim();
  const debounced = useDebounced(filter);
  const term = scanned ?? debounced;
  const isFoodTab = FOOD_TABS.some((candidate) => candidate.id === tab);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  useEffect(() => onSelectRef.current?.(selectedId), [selectedId]);

  const search = useQuery({ ...queries.foodSearch(term), enabled: tab === "search" && term.length >= 2 });
  const recent = useQuery({ ...queries.recentFoods, enabled: tab === "recent" });
  const frequent = useQuery({ ...queries.frequentFoods, enabled: tab === "frequent" });
  const mine = useQuery({ ...queries.myFoods, enabled: tab === "mine" });

  const active = tab === "search" ? search : tab === "recent" ? recent : tab === "frequent" ? frequent : mine;
  const listed: ListedFood[] =
    tab === "search"
      ? (search.data?.foods ?? []).map((food) => ({
          food,
          barcodeMatch: scanned !== undefined && food.barcode === scanned,
        }))
      : tab === "recent"
        ? (recent.data?.foods ?? []).map((row) => ({ food: row.food, last: row.last_quantity }))
        : tab === "frequent"
          ? (frequent.data?.foods ?? []).map((row) => ({ food: row.food, last: row.last_quantity }))
          : tab === "mine"
            ? (mine.data?.foods ?? []).map((food) => ({ food }))
            : [];
  const items = tab === "search" || filter === "" ? listed : listed.filter(foodMatches(filter));

  // One food for a scanned barcode opens it at once.
  const scanFoods = scanned !== undefined && search.isSuccess ? search.data.foods : undefined;
  const opened = useRef(0);
  useEffect(() => {
    if (scanCount === opened.current || !scanFoods) return;
    opened.current = scanCount;
    if (scanFoods.length === 1) setSelectedId(scanFoods[0]?.food_id);
  }, [scanCount, scanFoods]);
  const barcodeMiss = tab === "search" && scanFoods?.length === 0 ? scanned : undefined;

  const list = useRef<HTMLUListElement>(null);
  const selected = items.find((listed) => listed.food.food_id === selectedId);
  const closeSelected = () => {
    const id = selectedId;
    setSelectedId(undefined);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-food-id="${id}"]`)?.focus());
  };

  const searchByName = () => {
    setText("");
    setScanned(undefined);
    input.current?.focus();
  };

  const emptyText =
    tab === "search"
      ? term.length < 2
        ? "Type at least 2 letters, or a barcode."
        : "No foods match. Try fewer words, or create the food."
      : listed.length > 0
        ? "No foods here match your search. Try the Search tab."
        : tab === "mine"
          ? "You have no foods of your own yet."
          : "Nothing logged yet.";

  return (
    <div className="add-food">
      <header className="add-food__header">
        <div className="add-food__title">{title}</div>
        <div className="add-food__search field">
          <label htmlFor={searchId} className="visually-hidden">
            Search foods
          </label>
          <div className="search-row">
            <div className="search-input">
              <SearchIcon size={18} />
              <input
                id={searchId}
                ref={input}
                type="search"
                value={text}
                placeholder="Name, brand or barcode"
                autoComplete="off"
                onChange={(event) => {
                  setText(event.target.value);
                  setScanned(undefined);
                }}
              />
              {text !== "" && (
                <button
                  type="button"
                  className="search-input__clear"
                  aria-label="Clear search"
                  onClick={() => {
                    setText("");
                    setScanned(undefined);
                    input.current?.focus();
                  }}
                >
                  <CloseIcon size={18} />
                </button>
              )}
            </div>
            <button
              type="button"
              ref={scanButton}
              className="scan-button"
              aria-label="Scan"
              onClick={() => setScanning(true)}
            >
              <ScanIcon size={22} />
            </button>
          </div>
        </div>
        <Tabs label="Food lists" tabs={tabs} selected={tab} panelId="food-panel" onSelect={setTab} />
      </header>

      <main id="food-panel" role="tabpanel" aria-labelledby={`tab-${tab}`} className="add-food__main">
        {notice}
        {isFoodTab ? (
          <>
            {active.fetchStatus === "fetching" && <Loading label="Searching" />}
            {active.isError && <ErrorMessage>{describeError(active.error)}</ErrorMessage>}
            {barcodeMiss ? (
              <section
                role="status"
                aria-labelledby={`${searchId}-miss`}
                className="card card--padded scan-miss"
              >
                <h2 id={`${searchId}-miss`}>No food has barcode {barcodeMiss}</h2>
                <p className="text-14 muted">
                  Create it from the label, and the barcode is filled in for next time.
                </p>
              </section>
            ) : (
              active.isSuccess && (
                <p className="small muted" role="status">
                  {tab === "search" && scanned !== undefined
                    ? `Scanned barcode ${scanned}. ${items.length} ${items.length === 1 ? "food matches" : "foods match"}.${items.length > 1 ? " Pick the one that matches your label." : ""}`
                    : items.length === 0
                      ? emptyText
                      : tab === "search"
                        ? `${items.length} ${items.length === 1 ? "result" : "results"}. Pick the one that matches your label.`
                        : `${items.length} ${items.length === 1 ? "food" : "foods"}.`}
                </p>
              )
            )}
            {!active.isSuccess && tab === "search" && term.length < 2 && (
              <p className="small muted">{emptyText}</p>
            )}
            <FoodList items={items} onSelect={setSelectedId} list={list} />
            {selected && renderSelected(selected, closeSelected)}
            {typeof footer === "function" ? footer(barcodeMiss) : footer}
            {barcodeMiss && (
              <div className="button-grid">
                <button type="button" className="btn btn--small" onClick={() => setScanning(true)}>
                  Scan again
                </button>
                <button type="button" className="btn btn--small" onClick={searchByName}>
                  Search by name
                </button>
              </div>
            )}
          </>
        ) : (
          panel?.(tab as T, filter)
        )}
      </main>
      {scanning && (
        <BarcodeScanner
          onCode={(barcode) => {
            setText(barcode);
            setScanned(barcode);
            setScanCount((count) => count + 1);
            setSelectedId(undefined);
            setTab("search");
          }}
          onClose={() => {
            setScanning(false);
            scanButton.current?.focus();
          }}
          onType={() => input.current?.focus()}
        />
      )}
    </div>
  );
}
