import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config.ts";

export const testEnv = {
  DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
  PUBLIC_ORIGIN: "https://macros.test",
  ADMIN_ORIGIN: "https://macros.test:8443",
  RP_ID: "macros.test",
  BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-00",
  ALERT_WEBHOOK_URL: "https://hooks.example/macros",
  TZ: "Europe/London",
  // The option A sidecar address: test clients connect from elsewhere, so forwarding headers are ignored.
  TRUSTED_PROXY_IP: "10.213.7.2",
  // The admin API tests need it; app.test.ts covers the default, off.
  ADMIN_ENABLED: "true",
  WEB_DIST_DIR: fileURLToPath(new URL("./fixtures/web-dist", import.meta.url)),
};

export function testConfig(env: Record<string, string> = {}) {
  const config = parseConfig({ ...testEnv, ...env });
  if (!config.success) throw config.error;
  return config.data;
}
