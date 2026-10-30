import { parseArgs } from "node:util";
import type { normalisers } from "@macros/shared";
import type { Executor } from "../repository/index.ts";
import { cofidEdition, importCofid } from "./cofid-import.ts";

export const DATA_SHEET = "Labelling dataset";
export const NOTES_SHEET = "Dataset notes";
const USAGE = "usage: macros import cofid <path-to-xlsx> [--edition YYYY]";

export type ReadSheet = (path: string, sheet: string) => Promise<normalisers.CofidCell[][]>;

export interface ImportIo {
  db: Executor;
  readSheet: ReadSheet;
  out: (line: string) => void;
  err: (line: string) => void;
}

// macros import cofid <path> [--edition YYYY]. Exit 0 on success, 1 on a refused file, 64 on usage.
export async function importCommand(args: readonly string[], io: ImportIo): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch {
    io.err(USAGE);
    return 64;
  }
  const [source, path, ...extra] = parsed.positionals;
  if (source !== "cofid" || !path || extra.length > 0) {
    io.err(USAGE);
    return 64;
  }

  let rows: normalisers.CofidCell[][];
  let edition = parsed.values.edition;
  try {
    rows = await io.readSheet(path, DATA_SHEET);
    edition ??= cofidEdition(await io.readSheet(path, NOTES_SHEET));
  } catch (error) {
    io.err(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (!edition) {
    io.err(`No edition year in the "${NOTES_SHEET}" sheet. Give it with --edition YYYY.`);
    return 1;
  }

  const result = await importCofid(io.db, rows, edition);
  if (!result.ok) {
    io.err(`Refused, nothing imported: ${result.error.message}`);
    return 1;
  }
  const counts = result.value;
  io.out(
    `CoFID ${edition}: read ${counts.read}, inserted ${counts.inserted}, updated ${counts.updated}, unchanged ${counts.unchanged}, rejected ${counts.rejected}`,
  );
  for (const [reason, count] of Object.entries(counts.rejections).sort()) {
    io.out(`  rejected ${reason}: ${count}`);
  }
  return 0;
}

function parse(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { edition: { type: "string" } },
  });
}
