import { z } from "zod";
import { isoDate } from "./mcp/common.ts";
import type { Nutrients } from "./nutrients.ts";
import { roundTo } from "./rounding.ts";
import { sumNutrients } from "./totals.ts";

// The Apple Health export (SDD 12.3). Energy and macros only: the shortcut writes four samples a day.
export const HEALTH_NUTRIENTS = ["energy_kcal", "protein_g", "carbohydrate_g", "fat_g"] as const;
export type HealthNutrient = (typeof HEALTH_NUTRIENTS)[number];

const healthValue = z.number().nonnegative().finite().nullable();

// The four values a claim hands out, as day_records.health_totals stores them. Null means that no
// entry of the day knows the nutrient; the shortcut then skips that sample.
export const healthTotals = z.strictObject({
  energy_kcal: healthValue,
  protein_g: healthValue,
  carbohydrate_g: healthValue,
  fat_g: healthValue,
});
export type HealthTotals = z.infer<typeof healthTotals>;

// POST /api/health-export/claim. {} claims the oldest ready day; {"test": true} returns TEST_DAY values
// and changes nothing.
export const healthClaimRequest = z.strictObject({ test: z.boolean().optional() });

export const healthDay = healthTotals.extend({
  date: isoDate,
  // Noon on the date in the profile time zone, with that date's offset.
  at: z.string(),
});
export type HealthDay = z.infer<typeof healthDay>;
export const healthClaimResponse = z.strictObject({ day: healthDay.nullable() });

export const HEALTH_TEST_VALUES: HealthTotals = { energy_kcal: 1, protein_g: 2, carbohydrate_g: 3, fat_g: 4 };

// The canonical form: full-precision sums of the entry snapshots, then 0.1 kcal or 0.1 g. A day with
// no entries gives zeros (a completed zero-intake day, SDD 14).
export function healthTotalsOf(entries: readonly Nutrients[]): HealthTotals {
  const totals = sumNutrients(entries);
  const value = (key: HealthNutrient) => {
    const total = totals.nutrients[key];
    return totals.entries > 0 && total.unknown === totals.entries ? null : roundTo(total.value, 1);
  };
  return {
    energy_kcal: value("energy_kcal"),
    protein_g: value("protein_g"),
    carbohydrate_g: value("carbohydrate_g"),
    fat_g: value("fat_g"),
  };
}

export const sameHealthTotals = (a: HealthTotals, b: HealthTotals) =>
  HEALTH_NUTRIENTS.every((key) => a[key] === b[key]);

// The zone's UTC offset at an instant, in minutes east of UTC.
const offsetFormats = new Map<string, Intl.DateTimeFormat>();

function offsetMinutes(instant: Date, timeZone: string): number {
  let format = offsetFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
    offsetFormats.set(timeZone, format);
  }
  const name = format.formatToParts(instant).find((part) => part.type === "timeZoneName")?.value;
  const match = /^GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(name ?? "");
  if (!match) {
    throw new RangeError(`No UTC offset for ${timeZone}`);
  }
  if (!match[1]) {
    return 0;
  }
  return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

const HOUR_MS = 3_600_000;

// Noon on `date` in `timeZone`, with the offset in force at that moment, for example
// "2026-10-25T12:00:00+00:00" in Europe/Dublin.
//
// An offset is right when the instant "noon at that offset" really has that offset in the zone.
// Each offset in force within a day of noon UTC is a candidate. When two are right (noon falls in a
// repeated hour), the earlier instant wins. When none is right, noon does not exist on that date:
// the clock skips it, or the zone skips the whole date. Then `at` is noon with the offset in force
// before the change, which is the first valid time after the gap (Africa/Khartoum on 2000-01-15
// gives 12:00+02:00, which is 13:00 on the local clock).
export function noonAt(date: string, timeZone: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const noonUtc = new Date(0);
  noonUtc.setUTCFullYear(year, month - 1, day);
  noonUtc.setUTCHours(12);
  const offsetAt = (shiftMs: number) => offsetMinutes(new Date(noonUtc.getTime() + shiftMs), timeZone);
  const candidates = [...new Set([-26, -14, 0, 14].map((hours) => offsetAt(hours * HOUR_MS)))];
  const valid = candidates
    .filter((candidate) => offsetAt(-candidate * 60_000) === candidate)
    .sort((a, b) => b - a);
  const offset = valid[0] ?? offsetAt(-26 * HOUR_MS);
  const sign = offset < 0 ? "-" : "+";
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
  return `${date}T12:00:00${sign}${hours}:${minutes}`;
}
