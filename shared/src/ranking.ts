export interface Relevance {
  exact_barcode: boolean;
  // pg_trgm similarity of the query to search_text, 0 to 1.
  similarity: number;
  // True only when the query explicitly asks for this attribute and the candidate has it.
  brand_match: boolean;
  variant_match: boolean;
  pack_size_match: boolean;
  // A CoFID food or the user's custom food that the query names (server/src/foods/match.ts). Counts
  // only for a generic query.
  generic_match: boolean;
}

export interface RankSignals {
  // How often the user logged the food in the history window, and how many days ago they last did.
  times_logged: number;
  days_since_logged: number | null;
  own_custom: boolean;
  uk_ie: boolean;
  // Share of the nine nutrients that are known, 0 to 1.
  completeness: number;
  cofid: boolean;
}

export interface RankCandidate {
  relevance: Relevance;
  signals: RankSignals;
}

export interface Ranked<T extends RankCandidate> {
  candidate: T;
  tier: number;
  relevance: number;
  boost: number;
  score: number;
}

// Tiers: an exact barcode is above everything; otherwise one tier per explicitly requested brand,
// variant, or pack size the candidate matches. A higher tier always ranks first, so history and the
// other boosts can never overturn an explicit requirement in the query (SDD 11.6).
export const EXACT_BARCODE_TIER = 4;

export const HISTORY_BOOST_MAX = 0.08;
export const HISTORY_FREQUENCY_CAP = 10;
export const HISTORY_RECENCY_DAYS = 30;
export const CUSTOM_BOOST = 0.04;
export const UK_IE_BOOST = 0.02;
export const COMPLETENESS_BOOST_MAX = 0.02;
export const COFID_GENERIC_BOOST = 0.04;
// The sum of all boosts never exceeds this. Within a tier, a candidate whose similarity is lower by
// more than this can never overtake, so history never lifts a weak match above a strong one.
export const MAX_TOTAL_BOOST = 0.15;

export function tierOf(relevance: Relevance): number {
  if (relevance.exact_barcode) {
    return EXACT_BARCODE_TIER;
  }
  return [relevance.brand_match, relevance.variant_match, relevance.pack_size_match].filter(Boolean).length;
}

// `generic` is true for a query without brand terms, where CoFID's generic foods help.
export function boostScore(signals: RankSignals, generic: boolean): number {
  const frequency = clamp(signals.times_logged, 0, HISTORY_FREQUENCY_CAP) / HISTORY_FREQUENCY_CAP;
  const days = signals.days_since_logged;
  const recency =
    days === null || !Number.isFinite(days) || days < 0
      ? 0
      : 1 - Math.min(days, HISTORY_RECENCY_DAYS) / HISTORY_RECENCY_DAYS;
  const total =
    (HISTORY_BOOST_MAX * (frequency + recency)) / 2 +
    (signals.own_custom ? CUSTOM_BOOST : 0) +
    (signals.uk_ie ? UK_IE_BOOST : 0) +
    COMPLETENESS_BOOST_MAX * clamp(signals.completeness, 0, 1) +
    (generic && signals.cofid ? COFID_GENERIC_BOOST : 0);
  return Math.min(total, MAX_TOTAL_BOOST);
}

// Re-ranks candidates already filtered for visibility, scope, and retirement (SDD 11.6): by tier,
// then, for a generic query, the generic foods the query names, then by similarity plus bounded boosts,
// then by input order. So for "onion", "Onions, raw" outranks closer product names such as "Onion" with
// no label values or "Onion rings". History stays a bounded boost and never joins the named group.
export function rankCandidates<T extends RankCandidate>(
  candidates: readonly T[],
  query: { generic: boolean },
): Ranked<T>[] {
  const preferred = ({ candidate }: Ranked<T>) => query.generic && candidate.relevance.generic_match;
  return candidates
    .map((candidate, index) => {
      const relevance = clamp(candidate.relevance.similarity, 0, 1);
      const boost = boostScore(candidate.signals, query.generic);
      return {
        index,
        ranked: { candidate, tier: tierOf(candidate.relevance), relevance, boost, score: relevance + boost },
      };
    })
    .sort(
      (a, b) =>
        b.ranked.tier - a.ranked.tier ||
        Number(preferred(b.ranked)) - Number(preferred(a.ranked)) ||
        b.ranked.score - a.ranked.score ||
        a.index - b.index,
    )
    .map(({ ranked }) => ranked);
}

// NaN and other invalid inputs count as the lower bound.
function clamp(value: number, low: number, high: number): number {
  return Number.isFinite(value) ? Math.min(Math.max(value, low), high) : low;
}
