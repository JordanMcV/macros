import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { normalisers } from "@macros/shared";
import { readSheet } from "read-excel-file/node";

// The 2021 labelling dataset is about 440 KB; anything far larger is not that file.
export const MAX_INPUT_BYTES = 20 * 1024 * 1024;

export class InputTooLarge extends Error {}

export async function readCapped(
  stream: AsyncIterable<Uint8Array>,
  maxBytes = MAX_INPUT_BYTES,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > maxBytes) throw new InputTooLarge(`the input is larger than ${maxBytes} bytes`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// The bytes of a file, or of standard input when the path is "-". Both are capped.
export function readInput(path: string, stdin: AsyncIterable<Uint8Array>, maxBytes = MAX_INPUT_BYTES) {
  return readCapped(path === "-" ? stdin : createReadStream(path), maxBytes);
}

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Cells other than text and numbers, such as dates, become text, which the normaliser refuses. Text is
// read as stored (no trimming), so the normaliser sees a padded food code. Parse only bytes whose hash
// is known: the zip reader trusts the sizes the archive declares.
export async function parseSheet(bytes: Buffer, sheet: string): Promise<normalisers.CofidCell[][]> {
  const rows = await readSheet(bytes, sheet, { trim: false });
  return rows.map((cells) =>
    cells.map(
      (cell): normalisers.CofidCell =>
        cell === null || typeof cell === "string" || typeof cell === "number" ? cell : String(cell),
    ),
  );
}
