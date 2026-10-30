import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { DATA_SHEET, NOTES_SHEET } from "./cofid-command.ts";
import { InputTooLarge, readCapped, xlsxSheetReader } from "./xlsx.ts";

const fixture = new URL("../../test/fixtures/cofid/labelling.xlsx", import.meta.url);
const bytes = readFileSync(fixture);

describe("xlsxSheetReader", () => {
  it("reads a sheet from a file path", async () => {
    const rows = await xlsxSheetReader(Readable.from([]))(fixture.pathname, DATA_SHEET);
    expect(rows[1]?.slice(0, 2)).toEqual(["Food Code", "Food Name"]);
    expect(rows[3]?.slice(7, 9)).toEqual([1725.0833333333333, 416]);
    expect(rows[4]?.[16]).toBe("N");
  });

  it('reads standard input once for "-", for both sheets', async () => {
    let reads = 0;
    const stdin = (async function* () {
      reads += 1;
      yield bytes;
    })();
    const read = xlsxSheetReader(stdin);
    expect((await read("-", NOTES_SHEET))[1]?.[0]).toMatch(/^UK Composition of Foods Labelling dataset 2021/);
    expect((await read("-", DATA_SHEET)).length).toBe(6);
    expect(reads).toBe(1);
  });

  it("refuses standard input larger than the cap, before parsing it", async () => {
    await expect(
      readCapped(Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), 1000),
    ).rejects.toBeInstanceOf(InputTooLarge);
    await expect(xlsxSheetReader(Readable.from([bytes]), 1000)("-", DATA_SHEET)).rejects.toBeInstanceOf(
      InputTooLarge,
    );
  });

  it("rejects input that is not an xlsx file", async () => {
    await expect(
      xlsxSheetReader(Readable.from([Buffer.from("Food Code,Food Name\n")]))("-", DATA_SHEET),
    ).rejects.toThrow();
  });
});
