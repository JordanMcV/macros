import { describe, expect, it } from "vitest";
import { normalizeIp } from "./ip.ts";

describe("normalizeIp", () => {
  it.each([
    ["10.213.7.2", "10.213.7.2"],
    ["::ffff:10.213.7.2", "10.213.7.2"],
    ["::FFFF:10.213.7.2", "10.213.7.2"],
    ["::1", "::1"],
    ["::ffff:0ad5:0702", "10.213.7.2"],
    ["0:0:0:0:0:ffff:10.213.7.2", "10.213.7.2"],
    ["0000:0000:0000:0000:0000:FFFF:0AD5:0702", "10.213.7.2"],
    ["2001:DB8:0:0:0:0:0:1", "2001:db8::1"],
    ["2001:0db8::0001", "2001:db8::1"],
    ["::ffff:abcd", "::ffff:abcd"],
    ["not-an-ip", undefined],
    ["", undefined],
    [undefined, undefined],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeIp(input)).toBe(expected);
  });
});
