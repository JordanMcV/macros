import type { CofidRow } from "../cofid.ts";

// Hand-written rows in the labelling dataset layout (see cofid.ts). Cells mix numbers and text, as a
// spreadsheet reader returns them. Values are realistic, not copied from the dataset, whose licence
// does not allow redistribution here.

export const cheddar: CofidRow = {
  "Food Code": "12-321",
  "Food Name": "Cheese, Cheddar, average",
  "Energy (kcal)": 416,
  "Energy (kJ)": 1725,
  "Fat (g)": 34.9,
  "Saturates (g)": 21.7,
  "Carbohydrate (g)": 0.1,
  "Sugars (g)": 0.1,
  "Fibre (g)": 0,
  "Protein (g)": 25.4,
  "Salt (g)": 1.8,
};

export const oats: CofidRow = {
  "Food Code": "11-178",
  "Food Name": "Oats, rolled, raw",
  "Energy (kcal)": "375",
  "Energy (kJ)": "1580",
  "Fat (g)": "8.1",
  "Saturates (g)": "1.5",
  "Carbohydrate (g)": "60.4",
  "Sugars (g)": "1.1",
  "Fibre (g)": "9.0",
  "Protein (g)": "10.9",
  "Salt (g)": "Tr",
};

export const apple: CofidRow = {
  "Food Code": "14-319",
  "Food Name": "Apples, eating, raw, flesh and skin",
  "Energy (kcal)": 51,
  "Fat (g)": "0.1",
  "Saturates (g)": "N",
  "Carbohydrate (g)": 11.6,
  "Sugars (g)": 11.6,
  "Fibre (g)": 1.8,
  "Protein (g)": 0.6,
  "Salt (g)": "",
};

export const water: CofidRow = {
  "Food Code": "17-099",
  "Food Name": "Water, tap",
  "Energy (kcal)": 0,
  "Energy (kJ)": 0,
  "Fat (g)": 0,
  "Saturates (g)": 0,
  "Carbohydrate (g)": 0,
  "Sugars (g)": 0,
  "Fibre (g)": 0,
  "Protein (g)": 0,
  "Salt (g)": "Tr",
};

export const badSugars: CofidRow = {
  "Food Code": "11-500",
  "Food Name": "Biscuits, test",
  "Energy (kcal)": 480,
  "Carbohydrate (g)": 30,
  "Sugars (g)": 45,
};

export const badCell: CofidRow = {
  "Food Code": "11-501",
  "Food Name": "Bread, test",
  "Energy (kcal)": 240,
  "Protein (g)": "9.4 g",
};

export const noName: CofidRow = { "Food Code": "11-502", "Food Name": " " };

export const noCode: CofidRow = { "Food Code": null, "Food Name": "Butter, salted" };
