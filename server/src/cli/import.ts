// docker exec -i <worker container> macros import cofid - < Labelling-dataset-2021.xlsx
import { databaseUrl } from "../config.ts";
import { createDb } from "../db/client.ts";
import { importCommand } from "../foods/cofid-command.ts";
import { parseSheet, readInput } from "../foods/xlsx.ts";

const url = databaseUrl.safeParse(process.env.DATABASE_URL);
if (!url.success) {
  console.error("DATABASE_URL is missing or invalid.");
  process.exit(1);
}

const { pool, db } = createDb(url.data);
try {
  process.exitCode = await importCommand(process.argv.slice(2), {
    db,
    readInput: (path) => readInput(path, process.stdin),
    parseSheet,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
} finally {
  await pool.end();
}
