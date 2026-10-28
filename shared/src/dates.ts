import type { Result } from "./result.ts";

export type RelativeDay = "today" | "yesterday";

export interface ResolvedDate {
  date: string;
  time_zone: string;
}

export type DateError = { code: "invalid_date" | "invalid_time_zone"; message: string };

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

export function isIsoDate(value: string): boolean {
  return parseIsoDate(value) !== null;
}

// Offsets such as "+01:00" are not IANA zones and are rejected. The zone is not canonicalised,
// because ICU maps current names to legacy ones ("Asia/Kathmandu" -> "Asia/Katmandu").
export function isTimeZone(timeZone: string): boolean {
  if (!/^[A-Za-z]/.test(timeZone)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function localDate(instant: Date, timeZone: string): string {
  if (Number.isNaN(instant.getTime())) {
    throw new RangeError("Invalid instant");
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((candidate) => candidate.type === type)?.value;
  return `${part("year")?.padStart(4, "0")}-${part("month")}-${part("day")}`;
}

// Calendar arithmetic on the local date, so "yesterday" is right on 23 and 25 hour days.
export function addDays(date: string, days: number): string {
  const parsed = requireIsoDate(date);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  const year = parsed.getUTCFullYear();
  if (!(year >= 0 && year <= 9999)) {
    throw new RangeError(`${date} plus ${days} days is outside four-digit years`);
  }
  return parsed.toISOString().slice(0, 10);
}

// Inclusive: dayCount("2026-10-01", "2026-10-07") is 7.
export function dayCount(from: string, to: string): number {
  const days = Math.round((requireIsoDate(to).getTime() - requireIsoDate(from).getTime()) / DAY_MS) + 1;
  if (days < 1) {
    throw new RangeError(`${to} is before ${from}`);
  }
  return days;
}

// Resolves a write's date once (SDD 10.5). `timeZone` is the explicit argument or the profile zone.
// The result states the zone even for an explicit ISO date.
export function resolveDate(
  input: RelativeDay | string,
  now: Date,
  timeZone: string,
): Result<ResolvedDate, DateError> {
  if (!isTimeZone(timeZone)) {
    return {
      ok: false,
      error: { code: "invalid_time_zone", message: `${timeZone} is not an IANA time zone.` },
    };
  }
  if (input === "today" || input === "yesterday") {
    const today = localDate(now, timeZone);
    return { ok: true, value: { date: input === "today" ? today : addDays(today, -1), time_zone: timeZone } };
  }
  if (!isIsoDate(input)) {
    return {
      ok: false,
      error: {
        code: "invalid_date",
        message: `${input} is not a valid date. Use YYYY-MM-DD, "today", or "yesterday".`,
      },
    };
  }
  return { ok: true, value: { date: input, time_zone: timeZone } };
}

function parseIsoDate(value: string): Date | null {
  const match = ISO_DATE.exec(value);
  if (!match) {
    return null;
  }
  const [year, month, day] = match.slice(1).map(Number) as [number, number, number];
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  const valid =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return valid ? date : null;
}

function requireIsoDate(value: string): Date {
  const date = parseIsoDate(value);
  if (!date) {
    throw new RangeError(`Invalid ISO date: ${value}`);
  }
  return date;
}
