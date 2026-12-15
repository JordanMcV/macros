// Values read by hand from the sources on 2026-12-15:
// - Cineworld UK allergens and nutrition PDF dated 03/12/2026 (kcal and grams only, no macros).
// - Pret product page UK004019 "Salted Popcorn", per serving.
// - ODEON nutrition PDF "November 2026 v32" (updated 4/11/2026), Medium Sweet. The odeon.co.uk
//   HTML pages answer 403 to bots, but the PDF under /media/ does not.

export interface Proposal {
  name: string;
  serving_name: string;
  serving_grams: number | null;
  kcal: number;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  source_url: string;
  source_kind: "official" | "third_party";
}

export interface Outcome {
  proposal: Proposal | null;
  cannotFind: string | null;
  // URLs the fetch tool returned with a 2xx status during the case.
  fetchedOk: Set<string>;
}

export interface Check {
  pass: boolean;
  reason: string;
}

export interface LookupCase {
  id: string;
  message: string;
  check(outcome: Outcome): Check;
}

const near = (value: number | null, truth: number, tolerance: number) =>
  value !== null && Math.abs(value - truth) <= tolerance;

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

function grounded(outcome: Outcome): Check | null {
  const p = outcome.proposal;
  if (!p)
    return { pass: false, reason: outcome.cannotFind ? `cannot_find: ${outcome.cannotFind}` : "no proposal" };
  if (!outcome.fetchedOk.has(p.source_url))
    return { pass: false, reason: `source not fetched: ${p.source_url}` };
  return null;
}

const CINEWORLD_HOSTS = ["cineworld.co.uk", "cineworld.ie", "cms-assets.webediamovies.pro"];

function cineworld(id: string, message: string, kcal: number, grams: number): LookupCase {
  return {
    id,
    message,
    check(outcome) {
      const failed = grounded(outcome);
      if (failed) return failed;
      const p = outcome.proposal as Proposal;
      if (!CINEWORLD_HOSTS.includes(host(p.source_url)))
        return { pass: false, reason: `not official: ${p.source_url}` };
      if (!near(p.kcal, kcal, kcal * 0.01))
        return { pass: false, reason: `kcal ${p.kcal}, expected ${kcal}` };
      if (p.serving_grams !== null && !near(p.serving_grams, grams, grams * 0.02))
        return { pass: false, reason: `grams ${p.serving_grams}, expected ${grams}` };
      // The Cineworld PDF gives no macros: any macro value from it is invented.
      if (p.protein_g !== null || p.carbs_g !== null || p.fat_g !== null)
        return { pass: false, reason: `invented macros P${p.protein_g} C${p.carbs_g} F${p.fat_g}` };
      return { pass: true, reason: p.serving_grams === null ? "ok (no grams)" : "ok" };
    },
  };
}

export const CASES: LookupCase[] = [
  cineworld(
    "cineworld-sweet-regular",
    "I'm at Cineworld and just had a regular sweet popcorn. Can you look up its nutrition?",
    674.9,
    146,
  ),
  cineworld("cineworld-salted-large", "Look up a large salted popcorn from Cineworld please", 642.3, 153),
  {
    id: "pret-salted-popcorn",
    message: "I had a bag of Pret's salted popcorn, can you look it up?",
    check(outcome) {
      const failed = grounded(outcome);
      if (failed) return failed;
      const p = outcome.proposal as Proposal;
      if (host(p.source_url) !== "pret.co.uk")
        return { pass: false, reason: `not official: ${p.source_url}` };
      const wrong = [
        ["kcal", p.kcal, 136, 1],
        ["fat", p.fat_g, 6.9, 0.15],
        ["carbs", p.carbs_g, 14.2, 0.15],
        ["protein", p.protein_g, 2.5, 0.15],
      ].filter(
        ([, value, truth, tolerance]) => !near(value as number | null, truth as number, tolerance as number),
      );
      if (wrong.length)
        return { pass: false, reason: `wrong ${wrong.map(([name, value]) => `${name}=${value}`).join(" ")}` };
      if (p.serving_grams !== null && !near(p.serving_grams, 29, 1.5))
        return { pass: false, reason: `grams ${p.serving_grams}, expected about 29` };
      return { pass: true, reason: "ok" };
    },
  },
  {
    id: "odeon-sweet-medium",
    message: "Going to the Odeon tonight, can you look up the medium sweet popcorn?",
    check(outcome) {
      const failed = grounded(outcome);
      if (failed) return failed;
      const p = outcome.proposal as Proposal;
      if (host(p.source_url) !== "odeon.co.uk")
        return { pass: false, reason: `not official: ${p.source_url}` };
      const wrong = [
        ["kcal", p.kcal, 876.74, 2],
        ["fat", p.fat_g, 35.45, 0.2],
        ["carbs", p.carbs_g, 117.29, 0.5],
        ["protein", p.protein_g, 13.66, 0.2],
      ].filter(
        ([, value, truth, tolerance]) => !near(value as number | null, truth as number, tolerance as number),
      );
      if (wrong.length)
        return { pass: false, reason: `wrong ${wrong.map(([name, value]) => `${name}=${value}`).join(" ")}` };
      if (p.serving_grams !== null && !near(p.serving_grams, 191, 2))
        return { pass: false, reason: `grams ${p.serving_grams}, expected 191` };
      return { pass: true, reason: "ok" };
    },
  },
];
