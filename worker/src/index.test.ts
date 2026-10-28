import { describe, expect, it } from "vitest";
import { DEPENDS_ON } from "./index.ts";

describe("@macros/worker", () => {
  it("imports @macros/shared through the workspace", () => {
    expect(DEPENDS_ON).toBe("@macros/shared");
  });
});
