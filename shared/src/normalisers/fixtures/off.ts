import type { OffProduct } from "../off.ts";

// Hand-written records in the shapes of the OFF delta JSONL and the Hugging Face Parquet export.
// Barcodes and values are realistic, not copied from live products.

export const deltaBread: OffProduct = {
  code: "5099349001102",
  product_name: "Brennans Wholemeal Bread",
  product_name_en: "Brennans Wholemeal Bread",
  brands: "Brennans, Brennans Bread",
  countries_tags: ["en:ireland", "en:united-kingdom"],
  quantity: "800 g",
  product_quantity: "800",
  product_quantity_unit: "g",
  serving_size: "1 slice (40 g)",
  serving_quantity: "40",
  serving_quantity_unit: "g",
  nutrition_data_per: "100g",
  last_modified_t: 1792800000,
  rev: 27,
  nutriments: {
    "energy-kj": 1003,
    "energy-kj_100g": 1003,
    "energy-kj_unit": "kJ",
    "energy-kcal": 238,
    "energy-kcal_100g": 238,
    "energy-kcal_unit": "kcal",
    energy_100g: 1003,
    fat_100g: 3.2,
    "saturated-fat_100g": 0.6,
    carbohydrates_100g: 38.1,
    sugars_100g: 2.7,
    fiber_100g: 7.5,
    proteins_100g: 11.4,
    salt_100g: 0.9,
    salt_unit: "g",
    sodium_100g: 0.36,
  },
};

export const deltaCola: OffProduct = {
  code: "5449000133335",
  product_name: "Coca-Cola Zero Sugar",
  brands: "Coca-Cola",
  countries_tags: ["en:united-kingdom"],
  quantity: "330 ml",
  product_quantity: "330",
  product_quantity_unit: "ml",
  serving_size: "330 ml",
  serving_quantity: 330,
  serving_quantity_unit: "ml",
  nutrition_data_per: "100g",
  last_modified_t: 1792700000,
  rev: 112,
  nutriments: {
    "energy-kj_100g": 1.3,
    "energy-kcal_100g": 0.3,
    energy_100g: 1.3,
    fat_100g: 0,
    "saturated-fat_100g": 0,
    carbohydrates_100g: 0,
    sugars_100g: 0,
    proteins_100g: 0,
    salt_100g: 0.02,
  },
};

// Declares kcal and sodium only, so kJ and salt are derived. energy_100g was computed by OFF.
export const deltaCrisps: OffProduct = {
  code: "5000328000017",
  product_name: "Cheese & Onion Crisps",
  brands: "Hunky Dorys",
  countries_tags: ["en:ireland"],
  quantity: "6 x 25g",
  serving_size: "1 bag",
  nutrition_data_per: "100g",
  last_modified_t: "1792650000",
  rev: "9",
  nutriments: {
    "energy-kcal_100g": 527,
    energy_100g: 2205,
    fat_100g: 32,
    "saturated-fat_100g": 2.6,
    carbohydrates_100g: 52,
    sugars_100g: 3.1,
    proteins_100g: 6.1,
    sodium_100g: 0.6,
    sodium_unit: "mg",
  },
};

// Only prepared values: the label gives nutrition for the made-up gravy.
export const deltaGravy: OffProduct = {
  code: "5000354903429",
  product_name: "Gravy Granules for Meat",
  brands: "Bisto",
  countries_tags: ["en:united-kingdom"],
  quantity: "190 g",
  serving_size: "50 ml (prepared)",
  nutrition_data_prepared_per: "100g",
  last_modified_t: 1792600000,
  rev: 41,
  nutriments: {
    "energy-kj_prepared_100g": 66,
    "energy-kcal_prepared_100g": 16,
    fat_prepared_100g: 0.6,
    "saturated-fat_prepared_100g": 0.1,
    carbohydrates_prepared_100g: 2.5,
    sugars_prepared_100g: 0.2,
    proteins_prepared_100g: 0.1,
    salt_prepared_100g: 0.71,
  },
};

export const deltaFrance: OffProduct = {
  code: "3017620422003",
  product_name: "Pâte à tartiner aux noisettes",
  brands: "Ferrero",
  countries_tags: ["en:france"],
  quantity: "400 g",
  last_modified_t: 1792500000,
  rev: 300,
  nutriments: { "energy-kcal_100g": 539, fat_100g: 30.9, carbohydrates_100g: 57.5, sugars_100g: 56.3 },
};

export const deltaNoName: OffProduct = {
  code: "5012345678900",
  product_name: "  ",
  countries_tags: ["en:united-kingdom"],
  last_modified_t: 1792400000,
  rev: 1,
  nutriments: {},
};

export const deltaNoCode: OffProduct = {
  code: "",
  product_name: "Mystery biscuits",
  last_modified_t: 1792400000,
  rev: 1,
};

export const deltaImpossible: OffProduct = {
  code: "5098765432109",
  product_name: "Strawberry Jam",
  countries_tags: ["en:ireland"],
  last_modified_t: 1792400000,
  rev: 3,
  nutriments: { "energy-kcal_100g": 250, carbohydrates_100g: 20, sugars_100g: 60, fat_100g: 120 },
};

export const parquetBeans: OffProduct = {
  code: "5000157024671",
  product_name: [
    { lang: "main", text: "Baked Beanz" },
    { lang: "en", text: "Baked Beans in Tomato Sauce" },
  ],
  brands: "Heinz",
  countries_tags: ["en:united-kingdom", "en:ireland"],
  quantity: "415 g",
  serving_size: "1/2 can (207 g)",
  serving_quantity: "207",
  nutrition_data_per: "100g",
  last_modified_t: 1792300000,
  rev: 58,
  nutriments: [
    { name: "energy-kj", value: 335, "100g": 335, unit: "kJ" },
    { name: "energy-kcal", value: 79, "100g": 79, unit: "kcal" },
    { name: "energy", value: 335, "100g": 335, unit: "kJ" },
    { name: "fat", value: 0.2, "100g": 0.2, unit: "g" },
    { name: "saturated-fat", value: 0, "100g": 0, unit: "g" },
    { name: "carbohydrates", value: 12.5, "100g": 12.5, unit: "g" },
    { name: "sugars", value: 4.7, "100g": 4.7, unit: "g" },
    { name: "fiber", value: 3.7, "100g": 3.7, unit: "g" },
    { name: "proteins", value: 4.7, "100g": 4.7, unit: "g" },
    { name: "salt", value: 0.6, "100g": 0.6, unit: "g" },
  ],
};

export const parquetMilk: OffProduct = {
  code: "5011038120018",
  product_name: [{ lang: "main", text: "Avonmore Low Fat Milk" }],
  brands: "Avonmore",
  countries_tags: ["en:ireland"],
  quantity: "2 L",
  serving_size: "1 glass (250 ml / 258 g)",
  serving_quantity: "250",
  nutrition_data_per: "100g",
  last_modified_t: 1792200000,
  rev: 12,
  nutriments: [
    { name: "energy-kj", "100g": 187, unit: "kJ" },
    { name: "energy-kcal", "100g": 44, unit: "kcal" },
    { name: "fat", "100g": 1.5, unit: "g" },
    { name: "saturated-fat", "100g": 1, unit: "g" },
    { name: "carbohydrates", "100g": 5, unit: "g" },
    { name: "sugars", "100g": 5, unit: "g" },
    { name: "proteins", "100g": 3.4, unit: "g" },
    { name: "salt", "100g": 0.1, unit: "g" },
  ],
};
