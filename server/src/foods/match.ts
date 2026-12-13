import { normaliseSearchText } from "@macros/shared";

// Words that name a product variant. A query that names one asks for that variant explicitly
// (SDD 11.6: "unsweetened" yogurt). The list is short on purpose; a missed word only loses a tier.
const VARIANT_WORDS = new Set([
  "unsweetened",
  "sweetened",
  "light",
  "lite",
  "diet",
  "zero",
  "skimmed",
  "semi",
  "wholemeal",
  "wholegrain",
  "white",
  "brown",
  "organic",
  "plain",
  "natural",
  "greek",
  "salted",
  "unsalted",
  "smoked",
  "unsmoked",
  "decaf",
  "reduced",
  "original",
]);
// A qualifier joins the next word into one variant ("semi skimmed", "reduced sugar"), and "free"
// joins the word before it ("sugar free"). So a plain "skimmed" request does not match a semi
// skimmed product, and "reduced sugar" does not match "sugar free".
const QUALIFIERS = new Set(["semi", "reduced", "low", "half", "extra"]);
// Words that say how much, not what ("a pint of milk", "mozzarella ball"). Compared after stem().
const AMOUNT_WORDS = new Set(
  [
    "a",
    "an",
    "the",
    "of",
    "some",
    "my",
    "usual",
    "half",
    "pint",
    "glass",
    "cup",
    "mug",
    "bowl",
    "slice",
    "piece",
    "ball",
    "pot",
    "tub",
    "bag",
    "can",
    "bottle",
    "handful",
    "teaspoon",
    "tablespoon",
    "tsp",
    "tbsp",
    "portion",
    "serving",
    "gram",
    "litre",
  ].map(stem),
);
// Nutrition claims at the end of a name describe the food rather than name it ("Greek style yoghurt
// 0% fat", "low fat", "sugar free"). A claim word alone is a food word: "Garlic salt" is salt.
const CLAIM_WORDS = new Set(["fat", "sugar", "salt"]);
const CLAIM_LEADS = new Set([...QUALIFIERS, "no", "less"]);
// Pack-size units left as words once punctuation is gone ("Semi-skimmed milk 1 L").
const UNIT_WORDS = new Set(["kg", "g", "ml", "cl", "l"]);
// Words that, before the main word, make another food: peanut butter is not butter. The query must
// name them too. Short on purpose; most modifiers name a kind of the food ("cheese & onion crisps").
const OTHER_FOOD_BEFORE: Record<string, Set<string>> = {
  butter: new Set(["peanut", "almond", "cashew", "hazelnut", "nut", "cocoa", "apple", "shea"]),
};
// A percentage names a variant ("0% yoghurt", "2% milk"), unlike a count ("2 eggs").
const PERCENT = /(\d{1,3}(?:[.,]\d{1,2})?) ?%/g;
const PACK_TEXT_MAX = 200;
const NUMBER = "\\d{1,5}(?:[.,]\\d{1,3})?";
const UNIT = "kg|g|ml|cl|l";
const DASH = "\\p{Pd}\\u2212~";
// A range ("330-500 ml", "330 ml - 500 ml", "1–5 l") names no single size: both ends are removed.
const RANGE = new RegExp(
  `${NUMBER} ?(?:${UNIT})? ?[${DASH}] ?${NUMBER} ?(?:${UNIT})(?![\\p{L}\\p{N}])`,
  "giu",
);
// A size in the raw text, before punctuation is normalised away: "1.5 l", "1,5l", "330ml", with an
// optional count in front ("6 x 330 ml", "6x330ml", "6 × 330 ml").
const PACK_SIZE = new RegExp(
  `(?<![\\p{L}\\p{N}.,])(?:(\\d{1,3}) ?[x\u00d7] ?)?(${NUMBER}) ?(${UNIT})(?![\\p{L}\\p{N}])`,
  "giu",
);
const TO_BASE: Record<string, [unit: "g" | "ml", factor: number]> = {
  g: ["g", 1],
  kg: ["g", 1000],
  ml: ["ml", 1],
  cl: ["ml", 10],
  l: ["ml", 1000],
};

export interface QueryTerms {
  tokens: Set<string>;
  variants: string[];
  packSizes: PackSize[];
  percents: number[];
}

// A size in grams or millilitres, with the pack count when the text states one.
export interface PackSize {
  count: number | null;
  size: string;
}

export interface MatchFlags {
  brand_match: boolean;
  variant_match: boolean;
  pack_size_match: boolean;
  generic_match: boolean;
  head_match: boolean;
}

export function queryTerms(query: string): QueryTerms {
  const tokens = normaliseSearchText(query).split(" ").filter(Boolean);
  return {
    tokens: new Set(tokens),
    variants: [...variantPhrases(tokens)],
    packSizes: packSizes(query),
    percents: percents(query),
  };
}

// Conservative: a flag is true only when the query asks for the attribute and the candidate has it.
// Brand: every word of the candidate's brand is in the query. Variant: every variant phrase in the
// query is a variant phrase of the candidate. Pack size: a size in the query equals one in the
// candidate's name or brand, in grams or millilitres ("1.5 l" equals "1500 ml", never "5 l"), with the
// same count when the query states one. Ranges match nothing. Generic: see genericMatch. Head: see
// headMatch.
export function matchFlags(
  terms: QueryTerms,
  candidate: { searchText: string; name: string; brand: string | null; source: string },
): MatchFlags {
  const candidateVariants = variantPhrases(candidate.searchText.split(" ").filter(Boolean));
  const brandTokens = candidate.brand ? normaliseSearchText(candidate.brand).split(" ").filter(Boolean) : [];
  // Name and brand are read separately, so their join cannot make a size ("Bar 5" + "Lindt").
  const candidateSizes = [...packSizes(candidate.name), ...packSizes(candidate.brand ?? "")];
  return {
    brand_match: brandTokens.length > 0 && brandTokens.every((token) => terms.tokens.has(token)),
    variant_match:
      terms.variants.length > 0 && terms.variants.every((phrase) => candidateVariants.has(phrase)),
    pack_size_match: terms.packSizes.some((wanted) =>
      candidateSizes.some(
        (size) => size.size === wanted.size && (wanted.count === null || size.count === wanted.count),
      ),
    ),
    generic_match: genericMatch(terms, candidate),
    head_match: headMatch(terms, candidate),
  };
}

// The query names the food by its main word: every query word, apart from amounts and counts, is in
// the name (or in the brand, when the query names the whole brand), every percentage in the query is
// in the name, and one of the words is the main word. The main word is the last word of the name's
// head (the name before the first comma), not counting numbers, units, variant words, and nutrition
// claims at the end. So "milk" and "a pint of milk" name "Semi-skimmed milk" and "Milk, whole", but
// "onion" names neither "Onion rings" nor "Cheese & onion crisps", "whole milk" does not name
// "Semi-skimmed milk", and "0% yoghurt" does not name "Greek yoghurt 10%".
// Conservative on purpose: a miss leaves history a bounded boost, a false match lifts the wrong food.
export function headMatch(terms: QueryTerms, candidate: { name: string; brand: string | null }): boolean {
  const query = [...terms.tokens]
    .filter((token) => !/\d/.test(token))
    .map(stem)
    .filter((word) => !AMOUNT_WORDS.has(word));
  if (query.length === 0) {
    return false;
  }
  const words = (text: string) => normaliseSearchText(text).split(" ").filter(Boolean).map(stem);
  const brand = words(candidate.brand ?? "");
  const brandNamed = brand.length > 0 && brand.every((word) => query.includes(word));
  const available = new Set([...words(candidate.name), ...(brandNamed ? brand : [])]);
  const namePercents = percents(candidate.name);
  if (!terms.percents.every((wanted) => namePercents.includes(wanted))) {
    return false;
  }
  const head = words(candidate.name.split(",")[0] ?? "");
  const index = mainWordIndex(head);
  const main = head[index];
  if (main === undefined || !query.includes(main) || !query.every((word) => available.has(word))) {
    return false;
  }
  const before = head[index - 1];
  return before === undefined || !OTHER_FOOD_BEFORE[main]?.has(before) || query.includes(before);
}

// The index of the head's main word, or -1 when every word is a number, unit, variant, or claim.
function mainWordIndex(head: readonly string[]): number {
  let index = head.length - 1;
  while (index >= 0) {
    const word = head[index] ?? "";
    const previous = head[index - 1];
    if (/\d/.test(word) || UNIT_WORDS.has(word) || VARIANT_WORDS.has(word)) {
      index -= 1;
    } else if (word === "free" && previous !== undefined) {
      index -= 2;
    } else if (CLAIM_WORDS.has(word) && previous !== undefined && /\d/.test(previous)) {
      index -= 1;
    } else if (CLAIM_WORDS.has(word) && previous !== undefined && CLAIM_LEADS.has(previous)) {
      index -= 2;
    } else {
      return index;
    }
  }
  return -1;
}

function percents(text: string): number[] {
  return [...text.slice(0, PACK_TEXT_MAX).matchAll(PERCENT)].map((match) =>
    Number((match[1] ?? "").replace(",", ".")),
  );
}

// A generic food the query names: a CoFID food, or the user's own custom food, where every query word
// is in its name and every word of its head (the name before the first comma, "Onions" in "Onions,
// raw") is in the query, plurals folded. So "onion" names "Onions, raw", "Onions, baked", and a custom
// "Onion", but "onion rings" names none of them, and "onion" does not name "Onion bhajis, retail".
function genericMatch(terms: QueryTerms, candidate: { name: string; source: string }): boolean {
  if ((candidate.source !== "cofid" && candidate.source !== "custom") || terms.tokens.size === 0) {
    return false;
  }
  const words = (text: string) => normaliseSearchText(text).split(" ").filter(Boolean).map(stem);
  const query = new Set([...terms.tokens].map(stem));
  const name = new Set(words(candidate.name));
  const head = words(candidate.name.split(",")[0] ?? "");
  return (
    head.length > 0 && [...query].every((word) => name.has(word)) && head.every((word) => query.has(word))
  );
}

// A rough English plural fold. Both sides go through it, so it only needs to bring a singular and its
// plural to the same stem, not to a real word: "chilli" and "chillies", "berry" and "berries", and
// "cookie" and "cookies" all end in "i"; "tomatoes" and "peaches" lose "es"; "onions" loses "s".
// Words ending in "ss", "us", or "is" keep their "s" ("glass", "hummus", "couscous").
function stem(word: string): string {
  if (word.length <= 3) {
    return word;
  }
  if (word.endsWith("ies")) {
    return word.slice(0, -2);
  }
  if (word.endsWith("ie")) {
    return word.slice(0, -1);
  }
  if (/[^aeiou]y$/.test(word)) {
    return `${word.slice(0, -1)}i`;
  }
  if (/(?:oes|ches|shes|xes|sses)$/.test(word)) {
    return word.slice(0, -2);
  }
  if (word.endsWith("s") && !/(?:ss|us|is)$/.test(word)) {
    return word.slice(0, -1);
  }
  return word;
}

function variantPhrases(tokens: readonly string[]): Set<string> {
  const phrases = new Set<string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    const next = tokens[index + 1];
    if (QUALIFIERS.has(token) && next !== undefined) {
      phrases.add(`${token} ${next}`);
      index += 1;
    } else if (next === "free") {
      phrases.add(`${token} free`);
      index += 1;
    } else if (VARIANT_WORDS.has(token)) {
      phrases.add(token);
    }
  }
  return phrases;
}

// A query that states a count ("6 x 330 ml") matches only that count; one with only a size matches
// any count.
function packSizes(text: string): PackSize[] {
  const sizes: PackSize[] = [];
  const bounded = text.slice(0, PACK_TEXT_MAX).replace(RANGE, " ");
  for (const match of bounded.matchAll(PACK_SIZE)) {
    const [unit, factor] = TO_BASE[(match[3] ?? "").toLowerCase()] ?? [];
    const value = Number((match[2] ?? "").replace(",", ".")) * (factor ?? Number.NaN);
    if (unit && Number.isFinite(value) && value > 0) {
      sizes.push({
        count: match[1] ? Number(match[1]) : null,
        size: `${Math.round(value * 1000) / 1000}${unit}`,
      });
    }
  }
  return sizes;
}
