import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useId, useState } from "react";
import { diaryApi } from "../api/diary.ts";
import type { CreateFoodRequest, CreateFoodResult, Meal } from "../api/diary-contract.ts";
import { isApiError } from "../api/http.ts";
import { AppShell } from "../components/AppShell.tsx";
import { Tabs } from "../components/FoodBrowser.tsx";
import { PlusIcon } from "../components/icons.tsx";
import { UndoToast } from "../components/UndoToast.tsx";
import { ErrorMessage, Loading, WarningNotice } from "../components/ui.tsx";
import { foodMeta, formatKcal, MEAL_LABEL, NUTRIENT_LABEL, newIdempotencyKey } from "../lib/diary.ts";
import { describeError } from "../lib/errors.ts";
import { queries } from "../lib/queries.ts";
import { usePageTitle } from "../lib/title.ts";
import { writeError } from "../lib/writes.tsx";
import { SavedMealsManager } from "./SavedMeals.tsx";

type FoodsTab = "foods" | "saved";

const FOODS_TABS: { id: FoodsTab; label: string }[] = [
  { id: "foods", label: "Foods" },
  { id: "saved", label: "Saved meals" },
];

function MyFoodsList() {
  const foods = useQuery(queries.myFoods);
  const list = foods.data?.foods ?? [];
  return (
    <>
      <p className="text-14 muted">Foods you created. Only you can see them. Search finds them too.</p>
      {foods.isPending && <Loading />}
      {foods.isError && <ErrorMessage>{describeError(foods.error)}</ErrorMessage>}
      {foods.isSuccess && list.length === 0 && <p className="muted">You have no foods of your own yet.</p>}
      {list.length > 0 && (
        <ul className="card list">
          {list.map((food) => (
            <li key={food.food_id} className="food-item">
              <span className="food-row__text">
                <span className="food-row__name">{food.name}</span>
                <span className="small muted">{foodMeta(food)}</span>
              </span>
              {food.per_100.energy_kcal !== null && (
                <span className="food-row__kcal">
                  {formatKcal(food.per_100.energy_kcal)}
                  <span className="small muted">
                    <span className="visually-hidden"> kcal</span> per 100{" "}
                    {food.basis === "mass" ? "g" : "ml"}
                  </span>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function FoodsPage({ tab: initialTab = "foods" }: { tab?: FoodsTab }) {
  usePageTitle("My foods");
  const [tab, setTab] = useState<FoodsTab>(initialTab);
  return (
    <AppShell>
      <header className="app-header">
        <div className="app-header__inner app-header__inner--row">
          <h1>My foods</h1>
          {tab === "foods" ? (
            <Link to="/foods/new" className="btn btn--primary btn--small">
              <PlusIcon size={18} />
              Create a food
            </Link>
          ) : (
            <Link to="/foods/saved-meals/new" className="btn btn--primary btn--small">
              <PlusIcon size={18} />
              Create saved meal
            </Link>
          )}
        </div>
        <div className="app-header__tabs">
          <Tabs label="My foods" tabs={FOODS_TABS} selected={tab} panelId="foods-panel" onSelect={setTab} />
        </div>
      </header>
      <main id="foods-panel" role="tabpanel" aria-labelledby={`tab-${tab}`} className="app-main">
        {tab === "foods" ? <MyFoodsList /> : <SavedMealsManager />}
      </main>
      <UndoToast />
    </AppShell>
  );
}

const NUTRIENT_FIELDS = [
  "energy_kcal",
  "fat_g",
  "saturates_g",
  "carbohydrate_g",
  "sugars_g",
  "fibre_g",
  "protein_g",
  "salt_g",
] as const;

type NutrientField = (typeof NUTRIENT_FIELDS)[number];

const WARNING_TEXT: Record<CreateFoodResult["warnings"][number]["code"], string> = {
  invalid_value: "A value is not valid",
  sugars_above_carbohydrate: "Sugars are higher than carbohydrate",
  saturates_above_fat: "Saturates are higher than fat",
};

// Label values as printed. The server keeps them unchanged and returns advisory warnings (SDD 13.4).
export function CreateFoodPage({ date, meal, barcode }: { date?: string; meal?: Meal; barcode?: string }) {
  usePageTitle("Create a food");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    name: "",
    brand: "",
    barcode: barcode ?? "",
    valuesPer: "100g" as CreateFoodRequest["values_per"],
    servingLabel: "",
    servingSize: "",
  });
  const [values, setValues] = useState<Record<NutrientField, string>>(
    Object.fromEntries(NUTRIENT_FIELDS.map((key) => [key, ""])) as Record<NutrientField, string>,
  );
  const prefix = useId();
  const id = (name: string) => `${prefix}-${name}`;

  const servingUnit = form.valuesPer === "100ml" ? "ml" : "g";
  const hasServing = form.servingLabel.trim() !== "" && Number(form.servingSize) > 0;
  const valid =
    form.name.trim() !== "" &&
    Number(values.energy_kcal) >= 0 &&
    values.energy_kcal.trim() !== "" &&
    (form.valuesPer !== "serving" || hasServing);

  // One key per submit, kept for the automatic retry, so a lost response does not create two foods.
  const create = useMutation({
    retry: (failures, error) => failures < 1 && isApiError(error, 0),
    mutationFn: (body: CreateFoodRequest) => diaryApi.createFood(body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["foods"] }),
  });

  // The whole request is built once, at submit, so the retry sends exactly what the user submitted.
  const request = (): CreateFoodRequest => {
    const nutrients = Object.fromEntries(
      NUTRIENT_FIELDS.filter((field) => values[field].trim() !== "").map((field) => [
        field,
        Number(values[field]),
      ]),
    ) as CreateFoodRequest["nutrients"];
    const serving = hasServing
      ? {
          label: form.servingLabel.trim(),
          [servingUnit === "ml" ? "ml" : "grams"]: Number(form.servingSize),
        }
      : undefined;
    return {
      idempotency_key: newIdempotencyKey(),
      name: form.name.trim(),
      ...(form.brand.trim() ? { brand: form.brand.trim() } : {}),
      ...(form.barcode.trim() ? { barcode: form.barcode.trim() } : {}),
      values_per: form.valuesPer,
      nutrients,
      ...(form.valuesPer === "serving" && serving ? { serving } : {}),
      ...(form.valuesPer !== "serving" && serving ? { servings: [serving] } : {}),
    } as CreateFoodRequest;
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (valid) create.mutate(request());
  };

  if (create.data) {
    const { food, warnings } = create.data;
    return (
      <AppShell>
        <main className="app-main">
          <h1>Food created</h1>
          <p>
            <strong>{food.name}</strong> is in My foods.
          </p>
          {warnings.length > 0 && (
            <WarningNotice>
              Check the label: {warnings.map((warning) => WARNING_TEXT[warning.code]).join("; ")}. The values
              were saved as you entered them.
            </WarningNotice>
          )}
          {date && meal ? (
            <button
              type="button"
              className="btn btn--primary btn--medium"
              onClick={() =>
                navigate({
                  to: "/diary/$date/add",
                  params: { date },
                  search: { meal, tab: "mine", food: food.food_id },
                })
              }
            >
              Add it to {MEAL_LABEL[meal].toLowerCase()}
            </button>
          ) : (
            <Link to="/foods" className="btn btn--primary btn--medium">
              Back to My foods
            </Link>
          )}
        </main>
      </AppShell>
    );
  }

  const text = (name: "name" | "brand" | "barcode", label: string, extra: Record<string, unknown> = {}) => (
    <div className="field">
      <label htmlFor={id(name)}>{label}</label>
      <input
        id={id(name)}
        className="input"
        value={form[name]}
        onChange={(event) => setForm((current) => ({ ...current, [name]: event.target.value }))}
        {...extra}
      />
    </div>
  );

  return (
    <AppShell>
      <header className="app-header">
        <div className="app-header__inner">
          <h1>Create a food</h1>
          <span className="text-14 muted">
            Copy the values as printed on the label. Leave out what it does not give.
          </span>
        </div>
      </header>
      <main className="app-main">
        <form className="card card--padded" onSubmit={submit} noValidate>
          {text("name", "Name *", { maxLength: 200, required: true })}
          {text("brand", "Brand", { maxLength: 100 })}
          {text("barcode", "Barcode", { inputMode: "numeric", pattern: "\\d{8,14}" })}
          <fieldset className="fieldset">
            <legend>Values are per</legend>
            <div className="radio-row">
              {(
                [
                  ["100g", "100 g"],
                  ["100ml", "100 ml"],
                  ["serving", "Serving"],
                ] as const
              ).map(([value, label]) => (
                <label key={value} className="radio">
                  <input
                    type="radio"
                    name={id("values-per")}
                    value={value}
                    checked={form.valuesPer === value}
                    onChange={() => setForm((current) => ({ ...current, valuesPer: value }))}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="field-grid">
            <div className="field">
              <label htmlFor={id("serving-label")}>
                Serving name{form.valuesPer === "serving" ? " *" : ""}
              </label>
              <input
                id={id("serving-label")}
                className="input"
                placeholder="1 slice"
                maxLength={100}
                value={form.servingLabel}
                onChange={(event) => setForm((current) => ({ ...current, servingLabel: event.target.value }))}
              />
            </div>
            <div className="field">
              <label htmlFor={id("serving-size")}>
                Serving size, {servingUnit}
                {form.valuesPer === "serving" ? " *" : ""}
              </label>
              <input
                id={id("serving-size")}
                className="input"
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                value={form.servingSize}
                onChange={(event) => setForm((current) => ({ ...current, servingSize: event.target.value }))}
              />
            </div>
          </div>
          <fieldset className="fieldset">
            <legend>
              Nutrition{" "}
              {form.valuesPer === "serving"
                ? "per serving"
                : `per ${form.valuesPer === "100g" ? "100 g" : "100 ml"}`}
            </legend>
            <div className="field-grid">
              {NUTRIENT_FIELDS.map((field) => (
                <div className="field" key={field}>
                  <label htmlFor={id(field)}>
                    {NUTRIENT_LABEL[field]}, {field === "energy_kcal" ? "kcal *" : "g"}
                  </label>
                  <input
                    id={id(field)}
                    className="input"
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step="any"
                    value={values[field]}
                    onChange={(event) =>
                      setValues((current) => ({ ...current, [field]: event.target.value }))
                    }
                  />
                </div>
              ))}
            </div>
          </fieldset>
          <button
            type="submit"
            className="btn btn--primary btn--medium"
            disabled={!valid || create.isPending}
          >
            Create food
          </button>
          {!valid && (
            <p className="small muted">
              Name and energy are required
              {form.valuesPer === "serving" ? ", and the serving with its size" : ""}.
            </p>
          )}
          <ErrorMessage>{create.isError && writeError(create.error)}</ErrorMessage>
        </form>
      </main>
    </AppShell>
  );
}
