import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { DATA_SHEET } from "./cofid-command.ts";
import { InputTooLarge, parseSheet, readCapped, readInput, sha256 } from "./xlsx.ts";

const fixture = new URL("../../test/fixtures/cofid/labelling.xlsx", import.meta.url);
const bytes = readFileSync(fixture);
const dir = mkdtempSync(join(tmpdir(), "macros-xlsx-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("readInput", () => {
  it("reads a file, or standard input for -", async () => {
    expect(await readInput(fixture.pathname, Readable.from([]))).toEqual(bytes);
    expect(await readInput("-", Readable.from([bytes]))).toEqual(bytes);
  });

  it("caps a file and standard input alike", async () => {
    const big = join(dir, "big.xlsx");
    writeFileSync(big, Buffer.alloc(1200));
    await expect(readInput(big, Readable.from([]), 1000)).rejects.toBeInstanceOf(InputTooLarge);
    await expect(
      readInput("-", Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), 1000),
    ).rejects.toBeInstanceOf(InputTooLarge);
    await expect(readCapped(Readable.from([Buffer.alloc(1000)]), 1000)).resolves.toHaveLength(1000);
  });
});

describe("parseSheet", () => {
  it("reads the sheet's rows as text and numbers", async () => {
    const rows = await parseSheet(bytes, DATA_SHEET);
    expect(rows[1]?.slice(0, 2)).toEqual(["Food Code", "Food Name"]);
    expect(rows[3]?.slice(7, 9)).toEqual([1725.0833333333333, 416]);
    expect(rows[4]?.[16]).toBe("N");
  });

  it("rejects input that is not an xlsx file", async () => {
    await expect(parseSheet(Buffer.from("Food Code,Food Name\n"), DATA_SHEET)).rejects.toThrow();
  });
});

it("hashes the bytes with SHA-256", () => {
  expect(sha256(Buffer.from("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
