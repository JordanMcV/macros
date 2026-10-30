// Run at image build time. The worker reads the Hugging Face export through httpfs, and never installs
// extensions at run time (autoinstall is off), so the image carries the one it needs.
import { DuckDBInstance } from "@duckdb/node-api";

const directory = process.env.DUCKDB_EXTENSION_DIRECTORY;
if (!directory) {
  console.error("Set DUCKDB_EXTENSION_DIRECTORY");
  process.exit(1);
}
const instance = await DuckDBInstance.create(":memory:", { extension_directory: directory });
const connection = await instance.connect();
await connection.run("INSTALL httpfs");
await connection.run("LOAD httpfs");
const reader = await connection.runAndReadAll(
  "SELECT extension_name, extension_version, install_path FROM duckdb_extensions() WHERE extension_name = 'httpfs' AND loaded",
);
console.log(JSON.stringify(reader.getRowObjectsJson()));
connection.closeSync();
instance.closeSync();
