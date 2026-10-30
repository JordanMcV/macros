import type { normalisers } from "@macros/shared";
import { readSheet } from "read-excel-file/node";
import type { ReadSheet } from "./cofid-command.ts";

// The 2021 labelling dataset is about 440 KB; anything far larger is not that file.
export const MAX_STDIN_BYTES = 20 * 1024 * 1024;

export class InputTooLarge extends Error {}

export async function readCapped(
  stream: AsyncIterable<Uint8Array>,
  maxBytes = MAX_STDIN_BYTES,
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

// Reads a sheet from an .xlsx file, or from standard input when the path is "-" (read once, capped).
// Cells other than text and numbers, such as dates, become text, which the normaliser refuses.
export function xlsxSheetReader(stdin: AsyncIterable<Uint8Array>, maxBytes = MAX_STDIN_BYTES): ReadSheet {
  let buffered: Promise<Buffer> | undefined;
  return async (path, sheet) => {
    if (path === "-") buffered ??= readCapped(stdin, maxBytes);
    const input = buffered && path === "-" ? await buffered : path;
    const rows = await readSheet(input, sheet);
    return rows.map((cells) =>
      cells.map(
        (cell): normalisers.CofidCell =>
          cell === null || typeof cell === "string" || typeof cell === "number" ? cell : String(cell),
      ),
    );
  };
}
