import { describe, expect, it } from "vitest";
import { createScanConfirmer, expandUpcE, hasValidCheckDigit, normaliseScannedBarcode } from "./barcode.ts";

describe("hasValidCheckDigit", () => {
  it.each(["8720182592446", "4006381333931", "96385074", "036000291452"])("accepts %s", (code) => {
    expect(hasValidCheckDigit(code)).toBe(true);
  });

  it.each(["8720182592447", "96385075", "036000291453", "1234567", "abcdefgh", ""])("refuses %s", (code) => {
    expect(hasValidCheckDigit(code)).toBe(false);
  });
});

describe("expandUpcE", () => {
  it.each([
    ["01234565", "012345000065"],
    ["04252614", "042100005264"],
    ["01234133", "012300000413"],
    ["01234143", "012340000013"],
    ["01234558", "012345000058"],
  ])("expands %s to %s", (upcE, upcA) => {
    expect(expandUpcE(upcE)).toBe(upcA);
  });

  it.each(["21234565", "1234565", "0123456x"])("refuses %s", (code) => {
    expect(expandUpcE(code)).toBeNull();
  });
});

describe("normaliseScannedBarcode", () => {
  it.each([
    ["ean_13", "8720182592446", "8720182592446"],
    ["ean_8", "96385074", "96385074"],
    ["upc_a", "036000291452", "0036000291452"],
    ["upc_a", "0036000291452", "0036000291452"],
    ["upc_e", "04252614", "0042100005264"],
    ["ean_13", " 8720182592446 ", "8720182592446"],
  ])("%s %s becomes %s", (format, raw, expected) => {
    expect(normaliseScannedBarcode(format, raw)).toBe(expected);
  });

  it.each([
    ["ean_13", "8720182592447"],
    ["ean_13", "96385074"],
    ["ean_8", "8720182592446"],
    ["upc_a", "036000291453"],
    ["upc_e", "04252615"],
    ["qr_code", "8720182592446"],
    ["code_128", "8720182592446"],
  ])("refuses %s %s", (format, raw) => {
    expect(normaliseScannedBarcode(format, raw)).toBeNull();
  });
});

describe("createScanConfirmer", () => {
  it("accepts a code seen in two frames in a row", () => {
    const confirm = createScanConfirmer();
    expect(confirm("8720182592446")).toBeNull();
    expect(confirm("8720182592446")).toBe("8720182592446");
  });

  it("starts again after a different code or an empty frame", () => {
    const confirm = createScanConfirmer();
    expect(confirm("8720182592446")).toBeNull();
    expect(confirm("4006381333931")).toBeNull();
    expect(confirm(null)).toBeNull();
    expect(confirm("4006381333931")).toBeNull();
    expect(confirm("4006381333931")).toBe("4006381333931");
  });
});
