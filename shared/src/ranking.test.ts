import { describe, expect, it } from "vitest";
import {
  boostScore,
  EXACT_BARCODE_TIER,
  MAX_TOTAL_BOOST,
  type RankCandidate,
  type RankSignals,
  type Relevance,
  rankCandidates,
  tierOf,
} from "./ranking.ts";

interface Food extends RankCandidate {
  name: string;
}

const noRelevance: Relevance = {
  exact_barcode: false,
  similarity: 0,
  brand_match: false,
  variant_match: false,
  pack_size_match: false,
  generic_match: false,
  head_match: false,
};
const noSignals: RankSignals = {
  times_logged: 0,
  days_since_logged: null,
  own_custom: false,
  uk_ie: false,
  completeness: 0,
  cofid: false,
};
const maxSignals: RankSignals = {
  times_logged: 100,
  days_since_logged: 0,
  own_custom: true,
  uk_ie: true,
  completeness: 1,
  cofid: true,
};

function food(name: string, relevance: Partial<Relevance>, signals: Partial<RankSignals> = {}): Food {
  return { name, relevance: { ...noRelevance, ...relevance }, signals: { ...noSignals, ...signals } };
}

function names(foods: Food[], generic = false): string[] {
  return rankCandidates(foods, { generic }).map((ranked) => ranked.candidate.name);
}

describe("rankCandidates", () => {
  it("puts the unsweetened yogurt first for an unsweetened query, even against a closer, often-logged sweetened one", () => {
    const sweetened = food("Greek Style Yogurt, Sweetened", { similarity: 0.85 }, maxSignals);
    const unsweetened = food("Greek Style Yogurt, Unsweetened", { similarity: 0.6, variant_match: true });
    expect(names([sweetened, unsweetened])).toEqual([
      "Greek Style Yogurt, Unsweetened",
      "Greek Style Yogurt, Sweetened",
    ]);
  });

  it("ranks more explicit matches above fewer, whatever the boosts", () => {
    const both = food("Brennans Wholemeal 800 g", {
      similarity: 0.3,
      brand_match: true,
      pack_size_match: true,
    });
    const brand = food("Brennans Wholemeal 400 g", { similarity: 0.9, brand_match: true }, maxSignals);
    expect(names([brand, both])).toEqual(["Brennans Wholemeal 800 g", "Brennans Wholemeal 400 g"]);
  });

  it("lets history decide between near-equal matches in the same tier", () => {
    const usual = food(
      "Semi-skimmed milk, Avonmore",
      { similarity: 0.5 },
      { times_logged: 12, days_since_logged: 1 },
    );
    const other = food("Semi-skimmed milk, Dawn", { similarity: 0.52 });
    expect(names([other, usual])).toEqual(["Semi-skimmed milk, Avonmore", "Semi-skimmed milk, Dawn"]);
  });

  it("ranks an exact barcode match first", () => {
    const barcode = food("Coke Zero 330 ml", { exact_barcode: true });
    const text = food(
      "Coke Zero",
      { similarity: 1, brand_match: true, variant_match: true, pack_size_match: true },
      maxSignals,
    );
    expect(names([text, barcode])).toEqual(["Coke Zero 330 ml", "Coke Zero"]);
  });

  it("boosts CoFID only for a generic query", () => {
    const cofid = food("Apples, eating, raw", { similarity: 0.6 }, { cofid: true });
    const branded = food("Apple slices, Tesco", { similarity: 0.62 });
    expect(names([branded, cofid], true)).toEqual(["Apples, eating, raw", "Apple slices, Tesco"]);
    expect(names([branded, cofid], false)).toEqual(["Apple slices, Tesco", "Apples, eating, raw"]);
  });

  it("keeps the input order for equal scores, even when relevance and boosts differ", () => {
    const a = food("A", { similarity: 0.5 }, { uk_ie: true });
    const b = food("B", { similarity: 0.52 });
    expect(names([a, b])).toEqual(["A", "B"]);
    expect(names([b, a])).toEqual(["B", "A"]);
  });

  it("returns the score parts", () => {
    const [ranked] = rankCandidates([food("A", { similarity: 0.5, brand_match: true }, { uk_ie: true })], {
      generic: false,
    });
    expect(ranked).toMatchObject({ tier: 1, relevance: 0.5, boost: 0.02 });
    expect(ranked?.score).toBeCloseTo(0.52, 10);
  });

  it("orders by tier, and within a tier never lets boosts beat more than the boost bound", () => {
    let seed = 42;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const candidate = (index: number): Food =>
      food(
        String(index),
        {
          exact_barcode: random() < 0.05,
          similarity: random(),
          brand_match: random() < 0.3,
          variant_match: random() < 0.3,
          pack_size_match: random() < 0.3,
        },
        {
          times_logged: Math.floor(random() * 50),
          days_since_logged: random() < 0.5 ? null : Math.floor(random() * 60),
          own_custom: random() < 0.3,
          uk_ie: random() < 0.5,
          completeness: random(),
          cofid: random() < 0.3,
        },
      );
    for (let round = 0; round < 200; round += 1) {
      const ranked = rankCandidates(
        Array.from({ length: 8 }, (_, index) => candidate(index)),
        { generic: random() < 0.5 },
      );
      for (let i = 0; i < ranked.length; i += 1) {
        for (let j = i + 1; j < ranked.length; j += 1) {
          const [higher, lower] = [ranked[i], ranked[j]];
          if (higher && lower) {
            expect(higher.tier).toBeGreaterThanOrEqual(lower.tier);
            if (higher.tier === lower.tier) {
              expect(lower.relevance - higher.relevance).toBeLessThanOrEqual(MAX_TOTAL_BOOST);
            }
          }
        }
      }
    }
  });

  it("puts a CoFID food the query names above closer product names, for a generic query only", () => {
    const empty = food("Onion", { similarity: 1 }, { uk_ie: true });
    const rings = food("Onion rings", { similarity: 0.5 }, { uk_ie: true, completeness: 1 });
    const raw = food(
      "Onions, raw",
      { similarity: 0.42, generic_match: true },
      { cofid: true, completeness: 1 },
    );
    expect(names([empty, rings, raw], true)).toEqual(["Onions, raw", "Onion", "Onion rings"]);
    expect(names([empty, rings, raw], false)).toEqual(["Onion", "Onion rings", "Onions, raw"]);
  });

  it("keeps history a bounded boost: a weak logged match does not outrank a named generic food", () => {
    const raw = food("Onions, raw", { similarity: 0.42, generic_match: true }, { cofid: true });
    const rings = food("Onion rings", { similarity: 0.5 }, { times_logged: 1, days_since_logged: 89 });
    expect(names([rings, raw], true)).toEqual(["Onions, raw", "Onion rings"]);
  });

  it("never lifts a named CoFID food above an explicit match", () => {
    const raw = food("Yogurt, Greek style, plain", { similarity: 0.5, generic_match: true }, { cofid: true });
    const variant = food("Greek Yogurt Unsweetened", { similarity: 0.4, variant_match: true });
    expect(names([raw, variant], true)).toEqual(["Greek Yogurt Unsweetened", "Yogurt, Greek style, plain"]);
  });
});

describe("rankCandidates for the user's usual food", () => {
  const semi = food(
    "Semi-skimmed milk, Avonmore",
    { similarity: 0.19, head_match: true },
    { times_logged: 8, days_since_logged: 2 },
  );

  it("puts a logged food the query names first, above a closer match and a named CoFID food", () => {
    const whole = food("Whole milk, Avonmore", { similarity: 0.25, head_match: true }, { uk_ie: true });
    const cofid = food(
      "Milk, whole, pasteurised",
      { similarity: 0.16, generic_match: true, head_match: true },
      { cofid: true, completeness: 1 },
    );
    expect(names([whole, cofid, semi], true)).toEqual([
      "Semi-skimmed milk, Avonmore",
      "Milk, whole, pasteurised",
      "Whole milk, Avonmore",
    ]);
  });

  it("orders usual foods by how often and how recently they were logged, not by similarity", () => {
    const once = food(
      "Whole milk, Avonmore",
      { similarity: 0.6, head_match: true },
      { times_logged: 1, days_since_logged: 20 },
    );
    expect(names([once, semi])).toEqual(["Semi-skimmed milk, Avonmore", "Whole milk, Avonmore"]);
  });

  it("leaves a logged food the query does not name as a bounded boost", () => {
    const whole = food("Whole milk, Avonmore", { similarity: 0.5, head_match: true });
    const unnamed = { ...semi, relevance: { ...semi.relevance, head_match: false } };
    expect(names([unnamed, whole])).toEqual(["Whole milk, Avonmore", "Semi-skimmed milk, Avonmore"]);
  });

  it("needs history: a food the query names but the user never logged is not usual", () => {
    const named = food("Whole milk, Avonmore", { similarity: 0.19, head_match: true });
    const closer = food("Milk chocolate", { similarity: 0.3 });
    expect(names([named, closer])).toEqual(["Milk chocolate", "Whole milk, Avonmore"]);
  });

  it("never lifts a usual food above an explicit match", () => {
    const variant = food("Milk, skimmed", { similarity: 0.15, variant_match: true });
    expect(names([semi, variant])).toEqual(["Milk, skimmed", "Semi-skimmed milk, Avonmore"]);
  });
});

describe("tierOf", () => {
  it("counts explicit matches and puts an exact barcode above all", () => {
    expect(tierOf(noRelevance)).toBe(0);
    expect(tierOf({ ...noRelevance, brand_match: true, variant_match: true, pack_size_match: true })).toBe(3);
    expect(tierOf({ ...noRelevance, exact_barcode: true })).toBe(EXACT_BARCODE_TIER);
  });
});

describe("boostScore", () => {
  it("is zero without signals", () => {
    expect(boostScore(noSignals, true)).toBe(0);
  });

  it("never exceeds the total bound", () => {
    expect(boostScore(maxSignals, true)).toBe(MAX_TOTAL_BOOST);
  });

  it("caps frequency and fades recency over 30 days", () => {
    expect(boostScore({ ...noSignals, times_logged: 10 }, false)).toBe(
      boostScore({ ...noSignals, times_logged: 1000 }, false),
    );
    expect(boostScore({ ...noSignals, days_since_logged: 30 }, false)).toBe(0);
    expect(boostScore({ ...noSignals, days_since_logged: 15 }, false)).toBeCloseTo(0.02, 10);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3])(
    "treats days_since_logged of %d as absent",
    (days_since_logged) => {
      expect(boostScore({ ...noSignals, days_since_logged }, false)).toBe(0);
    },
  );

  it("treats invalid signals as absent", () => {
    expect(boostScore({ ...noSignals, times_logged: Number.NaN, completeness: -2 }, false)).toBe(0);
  });
});
