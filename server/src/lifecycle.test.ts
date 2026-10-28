import { afterEach, describe, expect, it, vi } from "vitest";
import { createShutdown } from "./lifecycle.ts";

describe("createShutdown", () => {
  afterEach(() => vi.restoreAllMocks());

  it("exits within the hard deadline when pool.end() never resolves (a checked-out client)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exits: number[] = [];
    const shutdown = createShutdown({
      servers: [{ close: (callback) => callback() }],
      pool: { end: () => new Promise<void>(() => {}) },
      graceMs: 10,
      hardMs: 50,
      exit: (code) => void exits.push(code),
    });
    void shutdown("SIGTERM");
    void shutdown("SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(exits).toEqual([1]);
  });

  it("closes stragglers after the grace period and exits 0 once everything is closed", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let pending: (() => void) | undefined;
    const server = {
      close: (callback: () => void) => {
        pending = callback;
      },
      closeAllConnections: () => pending?.(),
    };
    const exits: number[] = [];
    await createShutdown({
      servers: [server],
      pool: { end: async () => {} },
      graceMs: 10,
      hardMs: 1000,
      exit: (code) => void exits.push(code),
    })("SIGTERM");
    expect(exits).toEqual([0]);
  });
});
