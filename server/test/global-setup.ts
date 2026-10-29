import { testDatabaseKind } from "./database.ts";

const MESSAGES = {
  postgres: "[Test] Integration tests run against Postgres 17 in Testcontainers.",
  pglite: "[Test] TEST_DB=pglite: integration tests run against PGlite, not real Postgres.",
  none: "[Test] Docker is not available. Integration tests are SKIPPED. Set TEST_DB=pglite to run them against PGlite.",
};

export default function () {
  console.log(MESSAGES[testDatabaseKind ?? "none"]);
}
