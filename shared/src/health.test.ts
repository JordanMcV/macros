import { describe, expect, it } from "vitest";
import {
  healthClaimRequest,
  healthClaimResponse,
  healthTotals,
  healthTotalsOf,
  noonAt,
  sameHealthTotals,
} from "./health.ts";
import { type Nutrients, unknownNutrients } from "./nutrients.ts";

const entry = (values: Partial<Nutrients>): Nutrients => ({ ...unknownNutrients(), ...values });

const localClock = (at: string, timeZone: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(at));

describe("healthTotalsOf", () => {
  it("sums at full precision and rounds each total to 0.1 once", () => {
    // Rounded per entry first, these would give 0.2 + 0.2 = 0.4 g protein.
    const totals = healthTotalsOf([
      entry({ energy_kcal: 100.04, protein_g: 0.15, carbohydrate_g: 10, fat_g: 1.26 }),
      entry({ energy_kcal: 100.04, protein_g: 0.15, carbohydrate_g: 0, fat_g: 0 }),
    ]);
    expect(totals).toEqual({ energy_kcal: 200.1, protein_g: 0.3, carbohydrate_g: 10, fat_g: 1.3 });
  });

  it("gives null only when no entry knows the nutrient, and the known part otherwise", () => {
    expect(healthTotalsOf([entry({ energy_kcal: 300, protein_g: 5 }), entry({ energy_kcal: 200 })])).toEqual({
      energy_kcal: 500,
      protein_g: 5,
      carbohydrate_g: null,
      fat_g: null,
    });
  });

  it("gives zeros for a day with no entries", () => {
    expect(healthTotalsOf([])).toEqual({ energy_kcal: 0, protein_g: 0, carbohydrate_g: 0, fat_g: 0 });
  });

  it("leaves out every other nutrient", () => {
    expect(Object.keys(healthTotalsOf([entry({ salt_g: 1, sugars_g: 2, energy_kj: 3 })])).sort()).toEqual([
      "carbohydrate_g",
      "energy_kcal",
      "fat_g",
      "protein_g",
    ]);
  });
});

describe("sameHealthTotals", () => {
  const sent = { energy_kcal: 500, protein_g: 5, carbohydrate_g: null, fat_g: 0 };

  it("compares each value, null included", () => {
    expect(sameHealthTotals(sent, { ...sent })).toBe(true);
    expect(sameHealthTotals(sent, { ...sent, fat_g: null })).toBe(false);
    expect(sameHealthTotals(sent, { ...sent, carbohydrate_g: 0 })).toBe(false);
    expect(sameHealthTotals(sent, { ...sent, energy_kcal: 500.1 })).toBe(false);
  });
});

describe("noonAt", () => {
  it("uses the offset of each date across the end of summer time in Europe/Dublin", () => {
    expect(noonAt("2026-10-24", "Europe/Dublin")).toBe("2026-10-24T12:00:00+01:00");
    expect(noonAt("2026-10-25", "Europe/Dublin")).toBe("2026-10-25T12:00:00+00:00");
    expect(noonAt("2026-03-29", "Europe/Dublin")).toBe("2026-03-29T12:00:00+01:00");
  });

  it("writes negative and part-hour offsets", () => {
    expect(noonAt("2026-07-01", "America/St_Johns")).toBe("2026-07-01T12:00:00-02:30");
    expect(noonAt("2026-07-01", "Asia/Kathmandu")).toBe("2026-07-01T12:00:00+05:45");
    expect(noonAt("2026-07-01", "UTC")).toBe("2026-07-01T12:00:00+00:00");
  });

  it("gives noon with the earlier offset when the clock skips noon", () => {
    // Sudan moved from +02:00 to +03:00 at 12:00 on 15 January 2000: noon never showed on the clock.
    const at = noonAt("2000-01-15", "Africa/Khartoum");
    expect(at).toBe("2000-01-15T12:00:00+02:00");
    expect(localClock(at, "Africa/Khartoum")).toBe("15/01/2000, 13:00");
  });

  it("gives noon with the earlier offset when the zone skips the whole date", () => {
    // Samoa went from 29 to 31 December 2011.
    const at = noonAt("2011-12-30", "Pacific/Apia");
    expect(at).toBe("2011-12-30T12:00:00-10:00");
    expect(noonAt("2011-12-29", "Pacific/Apia")).toBe("2011-12-29T12:00:00-10:00");
    expect(noonAt("2011-12-31", "Pacific/Apia")).toBe("2011-12-31T12:00:00+14:00");
  });

  it("names the same instant as noon on the local clock, every day of 2026", () => {
    const zones = [
      "Europe/Dublin",
      "America/Los_Angeles",
      "America/St_Johns",
      "America/Santiago",
      "Pacific/Auckland",
      "Pacific/Chatham",
      "Australia/Lord_Howe",
      "Asia/Tokyo",
      "Asia/Kathmandu",
      "Africa/Cairo",
    ];
    for (const zone of zones) {
      for (let day = Date.UTC(2026, 0, 1); day < Date.UTC(2027, 0, 1); day += 86_400_000) {
        const date = new Date(day).toISOString().slice(0, 10);
        const [year, month, dayOfMonth] = date.split("-");
        expect(localClock(noonAt(date, zone), zone), `${zone} ${date}`).toBe(
          `${dayOfMonth}/${month}/${year}, 12:00`,
        );
      }
    }
  });
});

describe("health schemas", () => {
  it("accepts {} and a test flag, and nothing else", () => {
    expect(healthClaimRequest.safeParse({}).success).toBe(true);
    expect(healthClaimRequest.safeParse({ test: true }).success).toBe(true);
    expect(healthClaimRequest.safeParse({ test: "yes" }).success).toBe(false);
    expect(healthClaimRequest.safeParse({ days: 3 }).success).toBe(false);
  });

  it("holds exactly four values, each a non-negative number or null", () => {
    const sent = { energy_kcal: 1, protein_g: null, carbohydrate_g: 0, fat_g: 4 };
    expect(healthTotals.safeParse(sent).success).toBe(true);
    expect(healthTotals.safeParse({ ...sent, salt_g: 1 }).success).toBe(false);
    expect(healthTotals.safeParse({ ...sent, fat_g: -1 }).success).toBe(false);
    expect(healthTotals.safeParse({ ...sent, fat_g: "4" }).success).toBe(false);
    const { fat_g: _, ...three } = sent;
    expect(healthTotals.safeParse(three).success).toBe(false);
  });

  it("describes a claim answer with a day or null", () => {
    expect(healthClaimResponse.safeParse({ day: null }).success).toBe(true);
    const day = {
      date: "2026-10-25",
      at: "2026-10-25T12:00:00+00:00",
      energy_kcal: 1,
      protein_g: 2,
      carbohydrate_g: 3,
      fat_g: 4,
    };
    expect(healthClaimResponse.safeParse({ day }).success).toBe(true);
  });
});
