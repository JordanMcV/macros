import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";
import { E2E } from "./e2e/env.ts";

// One directory per run for the launcher's state. Workers load this file again but inherit the
// variable, so they all use the runner's directory. The runner removes it when it exits, also when
// the launcher fails to start, where globalTeardown does not run.
if (!process.env.E2E_STATE_DIR) {
  const stateDir = mkdtempSync(join(tmpdir(), "macros-e2e-"));
  process.env.E2E_STATE_DIR = stateDir;
  process.on("exit", () => rmSync(stateDir, { recursive: true, force: true }));
}

// One server and one database for the whole run, so the specs run in order, in one worker.
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: [["list"]],
  use: { browserName: "chromium", trace: "retain-on-failure" },
  webServer: {
    command: "node e2e/server.ts",
    url: `${E2E.publicOrigin}/healthz`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: { E2E_STATE_DIR: process.env.E2E_STATE_DIR },
    // Without this Playwright sends SIGKILL, and the launcher cannot close the database.
    gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
    stdout: "ignore",
    stderr: "pipe",
  },
});
