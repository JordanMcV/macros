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
const UNITS = new Set(["g", "kg", "ml", "cl", "l"]);
const SIZE_TOKEN = /^(\d{1,5})(g|kg|ml|cl|l)$/;
const NUMBER_TOKEN = /^\d{1,5}$/;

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
  return {
    tokens: new Set(tokens),
    variants: [...new Set(tokens.filter((token) => VARIANT_WORDS.has(token)))],
    packSizes: packSizes(tokens),
  };
}

// Conservative: a flag is true only when the query asks for the attribute and the candidate has it.
// Brand: every word of the candidate's brand is in the query. Variant: every variant word in the query
// is in the candidate's name or brand. Pack size: a number with a unit in the query ("330ml" or
// "330 ml") also appears in the candidate's text.
export function matchFlags(
  terms: QueryTerms,
  candidate: { searchText: string; brand: string | null },
): MatchFlags {
  const candidateTokens = candidate.searchText.split(" ").filter(Boolean);
  const candidateSet = new Set(candidateTokens);
  const brandTokens = candidate.brand ? normaliseSearchText(candidate.brand).split(" ").filter(Boolean) : [];
  const candidateSizes = packSizes(candidateTokens);
  return {
    brand_match: brandTokens.length > 0 && brandTokens.every((token) => terms.tokens.has(token)),
    variant_match: terms.variants.length > 0 && terms.variants.every((word) => candidateSet.has(word)),
    pack_size_match: [...terms.packSizes].some((size) => candidateSizes.has(size)),
  };
}

function packSizes(tokens: readonly string[]): Set<string> {
  const sizes = new Set<string>();
  tokens.forEach((token, index) => {
    const joined = SIZE_TOKEN.exec(token);
    if (joined) {
      sizes.add(`${Number(joined[1])}${joined[2]}`);
      return;
    }
    const unit = tokens[index + 1];
    if (NUMBER_TOKEN.test(token) && unit !== undefined && UNITS.has(unit)) {
      sizes.add(`${Number(token)}${unit}`);
    }
  });
  return sizes;
}
