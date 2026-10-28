import { describe, expect, it } from "vitest";
import { PACKAGE } from "./index.ts";

describe("@macros/shared", () => {
  it("resolves", () => {
    expect(PACKAGE).toBe("@macros/shared");
  });
});
