import { describe, expect, it } from "vitest";
import { normalizeIp } from "./ip.ts";

describe("normalizeIp", () => {
  it.each([
    ["10.213.7.2", "10.213.7.2"],
    ["::ffff:10.213.7.2", "10.213.7.2"],
    ["::FFFF:10.213.7.2", "10.213.7.2"],
    ["::1", "::1"],
    ["::ffff:abcd", "::ffff:abcd"],
    ["not-an-ip", undefined],
    ["", undefined],
    [undefined, undefined],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeIp(input)).toBe(expected);
  });
});
