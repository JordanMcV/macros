import { parseArgs } from "node:util";
import type { normalisers } from "@macros/shared";
import type { Executor } from "../repository/index.ts";
import { importCofid } from "./cofid-import.ts";
import { sha256 } from "./xlsx.ts";

export const DATA_SHEET = "Labelling dataset";
const USAGE = "usage: macros import cofid <path-to-xlsx | ->";

// The editions this code has been checked against, by the SHA-256 of the file. Only these files are
// parsed at all. A new edition needs a reviewed change here, and to the layout in cofid.ts.
export const COFID_EDITIONS: Readonly<Record<string, string>> = {
  // Labelling-dataset-2021_watercress-corrected.xlsx, 440,261 bytes.
  "26bdd207edf7325b805bde4535d4b0f68fd83f657b4ff3629a5cfa007f015ce1": "2021",
};

export interface ImportIo {
  db: Executor;
  readInput: (path: string) => Promise<Buffer>;
  parseSheet: (bytes: Buffer, sheet: string) => Promise<normalisers.CofidCell[][]>;
  editions?: Readonly<Record<string, string>>;
  out: (line: string) => void;
  err: (line: string) => void;
}

// macros import cofid <path | ->. Exit 0 on success, 1 on a refused file (nothing imported), 64 on usage.
export async function importCommand(args: readonly string[], io: ImportIo): Promise<number> {
  let positionals: string[];
  try {
    positionals = parseArgs({ args: [...args], allowPositionals: true, options: {} }).positionals;
  } catch {
    io.err(USAGE);
    return 64;
  }
  const [source, path, ...extra] = positionals;
  if (source !== "cofid" || !path || extra.length > 0) {
    io.err(USAGE);
    return 64;
  }

  let bytes: Buffer;
  try {
    bytes = await io.readInput(path);
  } catch (error) {
    io.err(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const hash = sha256(bytes);
  const edition = (io.editions ?? COFID_EDITIONS)[hash];
  if (!edition) {
    io.err(
      `Refused, nothing imported: ${path} (sha256 ${hash}) is not a known edition of the labelling dataset.`,
    );
    return 1;
  }

  let rows: normalisers.CofidCell[][];
  try {
    rows = await io.parseSheet(bytes, DATA_SHEET);
  } catch (error) {
    io.err(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const result = await importCofid(io.db, rows, edition);
  if (!result.ok) {
    io.err(`Refused, nothing imported: ${result.error.message}`);
    if (result.error.code === "rejected_rows") {
      for (const row of result.error.rows) {
        io.err(`  row ${row.row} ${row.code ?? "(no code)"}: ${row.reason} (${row.detail})`);
      }
      if (result.error.total > result.error.rows.length) {
        io.err(`  and ${result.error.total - result.error.rows.length} more`);
      }
    }
    return 1;
  }
  const counts = result.value;
  io.out(
    `CoFID ${edition}: read ${counts.read}, inserted ${counts.inserted}, updated ${counts.updated}, unchanged ${counts.unchanged}`,
  );
  return 0;
}
