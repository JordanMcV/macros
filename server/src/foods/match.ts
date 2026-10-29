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
const PACK_TEXT_MAX = 200;
// A size in the raw text, before punctuation is normalised away: "1.5 l", "1,5l", "330ml", "6 x 330 ml".
const PACK_SIZE = /(?<![\p{L}\p{N}.,])(\d{1,5}(?:[.,]\d{1,3})?) ?(kg|g|ml|cl|l)(?![\p{L}\p{N}])/giu;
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
  packSizes: Set<string>;
}

export interface MatchFlags {
  brand_match: boolean;
  variant_match: boolean;
  pack_size_match: boolean;
}

export function queryTerms(query: string): QueryTerms {
  const tokens = normaliseSearchText(query).split(" ").filter(Boolean);
  return { tokens: new Set(tokens), variants: [...variantPhrases(tokens)], packSizes: packSizes(query) };
}

// Conservative: a flag is true only when the query asks for the attribute and the candidate has it.
// Brand: every word of the candidate's brand is in the query. Variant: every variant phrase in the
// query is a variant phrase of the candidate. Pack size: a size in the query equals one in the
// candidate's name or brand, in grams or millilitres ("1.5 l" equals "1500 ml", never "5 l").
export function matchFlags(
  terms: QueryTerms,
  candidate: { searchText: string; name: string; brand: string | null },
): MatchFlags {
  const candidateVariants = variantPhrases(candidate.searchText.split(" ").filter(Boolean));
  const brandTokens = candidate.brand ? normaliseSearchText(candidate.brand).split(" ").filter(Boolean) : [];
  const candidateSizes = packSizes(`${candidate.name} ${candidate.brand ?? ""}`);
  return {
    brand_match: brandTokens.length > 0 && brandTokens.every((token) => terms.tokens.has(token)),
    variant_match:
      terms.variants.length > 0 && terms.variants.every((phrase) => candidateVariants.has(phrase)),
    pack_size_match: [...terms.packSizes].some((size) => candidateSizes.has(size)),
  };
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

function packSizes(text: string): Set<string> {
  const sizes = new Set<string>();
  for (const match of text.slice(0, PACK_TEXT_MAX).matchAll(PACK_SIZE)) {
    const [unit, factor] = TO_BASE[(match[2] ?? "").toLowerCase()] ?? [];
    const value = Number((match[1] ?? "").replace(",", ".")) * (factor ?? Number.NaN);
    if (unit && Number.isFinite(value) && value > 0) {
      sizes.add(`${Math.round(value * 1000) / 1000}${unit}`);
    }
  }
  return sizes;
}
