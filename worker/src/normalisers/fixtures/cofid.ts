import type { CofidRow } from "../cofid.ts";

// Hand-written rows in the assumed labelling dataset layout (see cofid.ts). Cells mix numbers and
// text, as a spreadsheet reader returns them. Values are realistic, not copied from the dataset.

export const cheddar: CofidRow = {
  FoodCode: "12-321",
  FoodName: "Cheese, Cheddar, average",
  Energy_KCAL: 416,
  Energy_KJ: 1725,
  Fat: 34.9,
  Saturates: 21.7,
  Carbohydrate: 0.1,
  Sugars: 0.1,
  Fibre: 0,
  Protein: 25.4,
  Salt: 1.8,
};

export const oats: CofidRow = {
  FoodCode: "11-178",
  FoodName: "Oats, rolled, raw",
  Energy_KCAL: "375",
  Energy_KJ: "1580",
  Fat: "8.1",
  Saturates: "1.5",
  Carbohydrate: "60.4",
  Sugars: "1.1",
  Fibre: "9.0",
  Protein: "10.9",
  Salt: "Tr",
};

export const apple: CofidRow = {
  FoodCode: "14-319",
  FoodName: "Apples, eating, raw, flesh and skin",
  Energy_KCAL: 51,
  Fat: "0.1",
  Saturates: "N",
  Carbohydrate: 11.6,
  Sugars: 11.6,
  Fibre: 1.8,
  Protein: 0.6,
  Salt: "",
};

export const water: CofidRow = {
  FoodCode: "17-099",
  FoodName: "Water, tap",
  Energy_KCAL: 0,
  Energy_KJ: 0,
  Fat: 0,
  Saturates: 0,
  Carbohydrate: 0,
  Sugars: 0,
  Fibre: 0,
  Protein: 0,
  Salt: "tr",
};

export const badSugars: CofidRow = {
  FoodCode: "11-500",
  FoodName: "Biscuits, test",
  Energy_KCAL: 480,
  Carbohydrate: 30,
  Sugars: 45,
};

export const badCell: CofidRow = {
  FoodCode: "11-501",
  FoodName: "Bread, test",
  Energy_KCAL: 240,
  Protein: "9.4 g",
};

export const noName: CofidRow = { FoodCode: "11-502", FoodName: " " };

export const noCode: CofidRow = { FoodCode: null, FoodName: "Butter, salted" };
