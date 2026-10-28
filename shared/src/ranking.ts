export interface Relevance {
  exact_barcode: boolean;
  // pg_trgm similarity of the query to search_text, 0 to 1.
  similarity: number;
  brand_match: boolean;
  variant_match: boolean;
  pack_size_match: boolean;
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
  relevance: number;
  boost: number;
  score: number;
}

export const EXACT_BARCODE_SCORE = 10;
export const BRAND_MATCH_WEIGHT = 0.2;
export const VARIANT_MATCH_WEIGHT = 0.3;
export const PACK_SIZE_MATCH_WEIGHT = 0.2;

export const HISTORY_BOOST_MAX = 0.08;
export const HISTORY_FREQUENCY_CAP = 10;
export const HISTORY_RECENCY_DAYS = 30;
export const CUSTOM_BOOST = 0.04;
export const UK_IE_BOOST = 0.02;
export const COMPLETENESS_BOOST_MAX = 0.02;
export const COFID_GENERIC_BOOST = 0.04;
// The sum of all boosts never exceeds this. A candidate whose relevance is lower by more than this
// can never overtake, so history never lifts a weak match above a strong one. Every match weight is
// larger, so a brand, variant, or pack-size match always outweighs the boosts.
export const MAX_TOTAL_BOOST = 0.15;

export function relevanceScore(relevance: Relevance): number {
  if (relevance.exact_barcode) {
    return EXACT_BARCODE_SCORE;
  }
  return (
    clamp(relevance.similarity, 0, 1) +
    (relevance.brand_match ? BRAND_MATCH_WEIGHT : 0) +
    (relevance.variant_match ? VARIANT_MATCH_WEIGHT : 0) +
    (relevance.pack_size_match ? PACK_SIZE_MATCH_WEIGHT : 0)
  );
}

// `generic` is true for a query without brand terms, where CoFID's generic foods help.
export function boostScore(signals: RankSignals, generic: boolean): number {
  const frequency = clamp(signals.times_logged, 0, HISTORY_FREQUENCY_CAP) / HISTORY_FREQUENCY_CAP;
  const recency =
    signals.days_since_logged === null
      ? 0
      : 1 - clamp(signals.days_since_logged, 0, HISTORY_RECENCY_DAYS) / HISTORY_RECENCY_DAYS;
  const total =
    (HISTORY_BOOST_MAX * (frequency + recency)) / 2 +
    (signals.own_custom ? CUSTOM_BOOST : 0) +
    (signals.uk_ie ? UK_IE_BOOST : 0) +
    COMPLETENESS_BOOST_MAX * clamp(signals.completeness, 0, 1) +
    (generic && signals.cofid ? COFID_GENERIC_BOOST : 0);
  return Math.min(total, MAX_TOTAL_BOOST);
}

// Re-ranks candidates already filtered for visibility, scope, and retirement (SDD 11.6). Ties keep
// the input order.
export function rankCandidates<T extends RankCandidate>(
  candidates: readonly T[],
  query: { generic: boolean },
): Ranked<T>[] {
  return candidates
    .map((candidate) => {
      const relevance = relevanceScore(candidate.relevance);
      const boost = boostScore(candidate.signals, query.generic);
      return { candidate, relevance, boost, score: relevance + boost };
    })
    .sort((a, b) => b.score - a.score || b.relevance - a.relevance);
}

// NaN and other invalid inputs count as the lower bound.
function clamp(value: number, low: number, high: number): number {
  return Number.isFinite(value) ? Math.min(Math.max(value, low), high) : low;
}
