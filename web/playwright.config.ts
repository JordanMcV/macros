import { defineConfig } from "@playwright/test";
import { E2E } from "./e2e/env.ts";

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
    stdout: "ignore",
    stderr: "pipe",
  },
});
