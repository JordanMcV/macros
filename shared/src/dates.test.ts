import { describe, expect, it } from "vitest";
import { addDays, dayCount, isIsoDate, isTimeZone, localDate, resolveDate } from "./dates.ts";

function resolved(input: string, instant: string, timeZone: string) {
  const result = resolveDate(input, new Date(instant), timeZone);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value.date;
}

describe("isIsoDate", () => {
  it.each(["2026-10-26", "2028-02-29", "2000-02-29", "0001-01-01", "9999-12-31"])("accepts %s", (value) => {
    expect(isIsoDate(value)).toBe(true);
  });

  it.each([
    "2026-02-29",
    "1900-02-29",
    "2026-04-31",
    "2026-13-01",
    "2026-00-10",
    "2026-10-00",
    "2026-1-5",
    "20261026",
    "2026-10-26T00:00",
    " 2026-10-26",
    "26-10-2026",
    "today",
    "",
  ])("rejects %j", (value) => {
    expect(isIsoDate(value)).toBe(false);
  });
});

describe("isTimeZone", () => {
  it.each(["Europe/Dublin", "Asia/Kathmandu", "Asia/Katmandu", "UTC", "europe/dublin"])(
    "accepts %s",
    (value) => {
      expect(isTimeZone(value)).toBe(true);
    },
  );

  it.each(["+01:00", "-05:30", "Mars/Base", "", "Europe/"])("rejects %j", (value) => {
    expect(isTimeZone(value)).toBe(false);
  });
});

describe("localDate", () => {
  it("formats the local calendar date", () => {
    expect(localDate(new Date("2026-10-26T12:00:00Z"), "Europe/Dublin")).toBe("2026-10-26");
    expect(localDate(new Date("2027-01-01T05:00:00Z"), "America/Los_Angeles")).toBe("2026-12-31");
    expect(localDate(new Date("2026-12-31T10:00:00Z"), "Pacific/Kiritimati")).toBe("2027-01-01");
  });

  it("rejects an invalid instant", () => {
    expect(() => localDate(new Date("nope"), "UTC")).toThrow(RangeError);
  });
});

describe("addDays", () => {
  it.each([
    ["2026-10-26", -1, "2026-10-25"],
    ["2028-03-01", -1, "2028-02-29"],
    ["2026-03-01", -1, "2026-02-28"],
    ["2026-12-31", 1, "2027-01-01"],
    ["2027-01-01", -1, "2026-12-31"],
    ["2026-10-24", 2, "2026-10-26"],
    ["0001-01-02", -1, "0001-01-01"],
  ] as const)("adds to %s %d days", (date, days, expected) => {
    expect(addDays(date, days)).toBe(expected);
  });

  it("rejects an invalid date", () => {
    expect(() => addDays("2026-02-30", 1)).toThrow(RangeError);
  });

  it("rejects a result outside four-digit years", () => {
    expect(() => addDays("9999-12-31", 1)).toThrow(RangeError);
    expect(() => addDays("0000-01-01", -1)).toThrow(RangeError);
    expect(addDays("0000-01-02", -1)).toBe("0000-01-01");
  });
});

describe("dayCount", () => {
  it("counts days inclusively", () => {
    expect(dayCount("2026-10-01", "2026-10-07")).toBe(7);
    expect(dayCount("2026-10-26", "2026-10-26")).toBe(1);
    expect(dayCount("2026-10-24", "2026-10-26")).toBe(3);
    expect(dayCount("2026-03-28", "2026-03-30")).toBe(3);
    expect(dayCount("2028-02-01", "2028-03-01")).toBe(30);
  });

  it("rejects a reversed range", () => {
    expect(() => dayCount("2026-10-07", "2026-10-01")).toThrow(RangeError);
  });
});

describe("resolveDate", () => {
  it("returns the zone it used with the date", () => {
    expect(resolveDate("today", new Date("2026-10-26T12:00:00Z"), "Europe/Dublin")).toEqual({
      ok: true,
      value: { date: "2026-10-26", time_zone: "Europe/Dublin" },
    });
  });

  it("passes an explicit ISO date through and still states the zone", () => {
    expect(resolveDate("2026-10-20", new Date("2026-10-26T12:00:00Z"), "Asia/Kathmandu")).toEqual({
      ok: true,
      value: { date: "2026-10-20", time_zone: "Asia/Kathmandu" },
    });
  });

  it("rejects an invalid date", () => {
    expect(resolveDate("2026-02-30", new Date(), "UTC")).toMatchObject({
      ok: false,
      error: { code: "invalid_date" },
    });
    expect(resolveDate("Today", new Date(), "UTC")).toMatchObject({
      ok: false,
      error: { code: "invalid_date" },
    });
  });

  it("rejects an invalid time zone before the date", () => {
    expect(resolveDate("today", new Date(), "+01:00")).toMatchObject({
      ok: false,
      error: { code: "invalid_time_zone" },
    });
  });

  describe("Europe/Dublin across DST", () => {
    it("changes date at local midnight in winter time", () => {
      expect(resolved("today", "2026-03-28T23:59:00Z", "Europe/Dublin")).toBe("2026-03-28");
      expect(resolved("today", "2026-03-29T00:00:00Z", "Europe/Dublin")).toBe("2026-03-29");
    });

    it("changes date at local midnight in summer time", () => {
      expect(resolved("today", "2026-06-30T22:59:00Z", "Europe/Dublin")).toBe("2026-06-30");
      expect(resolved("today", "2026-06-30T23:00:00Z", "Europe/Dublin")).toBe("2026-07-01");
    });

    it("resolves yesterday after the 23 hour day by calendar, not by subtracting 24 hours", () => {
      expect(resolved("today", "2026-03-29T23:30:00Z", "Europe/Dublin")).toBe("2026-03-30");
      expect(resolved("yesterday", "2026-03-29T23:30:00Z", "Europe/Dublin")).toBe("2026-03-29");
    });

    it("keeps the same date through the repeated hour when summer time ends", () => {
      expect(resolved("today", "2026-10-24T23:30:00Z", "Europe/Dublin")).toBe("2026-10-25");
      expect(resolved("today", "2026-10-25T00:30:00Z", "Europe/Dublin")).toBe("2026-10-25");
      expect(resolved("today", "2026-10-25T01:30:00Z", "Europe/Dublin")).toBe("2026-10-25");
      expect(resolved("today", "2026-10-25T23:59:00Z", "Europe/Dublin")).toBe("2026-10-25");
      expect(resolved("yesterday", "2026-10-26T00:30:00Z", "Europe/Dublin")).toBe("2026-10-25");
      expect(resolved("yesterday", "2026-10-25T23:30:00Z", "Europe/Dublin")).toBe("2026-10-24");
    });
  });

  describe("zones with non-hour offsets", () => {
    it("uses +05:45 in Asia/Kathmandu", () => {
      expect(resolved("today", "2026-10-25T18:14:00Z", "Asia/Kathmandu")).toBe("2026-10-25");
      expect(resolved("today", "2026-10-25T18:15:00Z", "Asia/Kathmandu")).toBe("2026-10-26");
      expect(resolved("yesterday", "2026-10-25T18:15:00Z", "Asia/Kathmandu")).toBe("2026-10-25");
    });

    it("follows Australia/Adelaide from +09:30 to +10:30", () => {
      expect(resolved("today", "2026-10-03T14:29:00Z", "Australia/Adelaide")).toBe("2026-10-03");
      expect(resolved("today", "2026-10-03T14:30:00Z", "Australia/Adelaide")).toBe("2026-10-04");
      expect(resolved("today", "2026-10-04T13:29:00Z", "Australia/Adelaide")).toBe("2026-10-04");
      expect(resolved("today", "2026-10-04T13:30:00Z", "Australia/Adelaide")).toBe("2026-10-05");
    });

    it("uses +13:45 in Pacific/Chatham summer time", () => {
      expect(resolved("today", "2026-10-28T10:14:00Z", "Pacific/Chatham")).toBe("2026-10-28");
      expect(resolved("today", "2026-10-28T10:15:00Z", "Pacific/Chatham")).toBe("2026-10-29");
    });
  });

  it("gives the same instant different dates in different zones", () => {
    const instant = "2026-10-26T23:30:00Z";
    expect(resolved("today", instant, "Europe/Dublin")).toBe("2026-10-26");
    expect(resolved("today", instant, "Asia/Kathmandu")).toBe("2026-10-27");
    expect(resolved("today", instant, "America/New_York")).toBe("2026-10-26");
  });
});
