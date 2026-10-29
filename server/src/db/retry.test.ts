import { describe, expect, it, vi } from "vitest";
import { retryOnConflict } from "./retry.ts";

const conflict = (code: string) =>
  Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("x"), { code }) });

describe("retryOnConflict", () => {
  it("retries deadlocks and serialization failures, then succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    const result = await retryOnConflict(async () => {
      calls++;
      if (calls === 1) throw conflict("40P01");
      if (calls === 2) throw conflict("40001");
      return "done";
    });
    expect(result).toBe("done");
    expect(calls).toBe(3);
    vi.restoreAllMocks();
  });

  it("gives up after the last attempt, and never retries other errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    await expect(
      retryOnConflict(async () => {
        calls++;
        throw conflict("40P01");
      }, 2),
    ).rejects.toThrow();
    expect(calls).toBe(2);
    calls = 0;
    await expect(
      retryOnConflict(async () => {
        calls++;
        throw conflict("23505");
      }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
    vi.restoreAllMocks();
  });
});
