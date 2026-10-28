import { getContainerRuntimeClient } from "testcontainers";

export default async function () {
  try {
    await getContainerRuntimeClient();
    console.log("[Test] Integration tests run against Postgres 17 in Testcontainers.");
  } catch {
    console.log(
      process.env.TEST_DB === "pglite"
        ? "[Test] Docker is not available. Integration tests run against PGlite, not real Postgres."
        : "[Test] Docker is not available. Integration tests are SKIPPED. Set TEST_DB=pglite to run them against PGlite.",
    );
  }
}
