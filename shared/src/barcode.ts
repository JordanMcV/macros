// Retail barcode formats the scanner accepts. The names match the BarcodeDetector API.
export const SCAN_FORMATS = ["ean_13", "ean_8", "upc_a", "upc_e"] as const;
export type ScanFormat = (typeof SCAN_FORMATS)[number];

// GS1 mod-10: weights 3 and 1 alternate from the digit next to the check digit.
export function hasValidCheckDigit(digits: string): boolean {
  if (!/^\d{8,14}$/.test(digits)) return false;
  let sum = 0;
  for (let i = digits.length - 2, weight = 3; i >= 0; i -= 1, weight = 4 - weight) {
    sum += Number(digits[i]) * weight;
  }
  return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1]);
}

// UPC-E (8 digits: number system, six data digits, check digit) to the 12-digit UPC-A it encodes.
export function expandUpcE(code: string): string | null {
  if (!/^[01]\d{7}$/.test(code)) return null;
  const [system, d1, d2, d3, d4, d5, d6, check] = code;
  const body =
    d6 === "0" || d6 === "1" || d6 === "2"
      ? `${d1}${d2}${d6}0000${d3}${d4}${d5}`
      : d6 === "3"
        ? `${d1}${d2}${d3}00000${d4}${d5}`
        : d6 === "4"
          ? `${d1}${d2}${d3}${d4}00000${d5}`
          : `${d1}${d2}${d3}${d4}${d5}0000${d6}`;
  return `${system}${body}${check}`;
}

// A decoded value as Open Food Facts stores it, or null when it is not a valid retail code. OFF keeps
// UPC-A as EAN-13 with a leading zero, and the food search matches barcodes exactly.
export function normaliseScannedBarcode(format: string, raw: string): string | null {
  const value = raw.trim();
  switch (format) {
    case "ean_13":
    case "ean_8":
      return (format === "ean_13" ? /^\d{13}$/ : /^\d{8}$/).test(value) && hasValidCheckDigit(value)
        ? value
        : null;
    case "upc_a": {
      const upcA = /^0\d{12}$/.test(value) ? value.slice(1) : value;
      return /^\d{12}$/.test(upcA) && hasValidCheckDigit(upcA) ? `0${upcA}` : null;
    }
    case "upc_e": {
      const upcA = expandUpcE(value);
      return upcA && hasValidCheckDigit(upcA) ? `0${upcA}` : null;
    }
    default:
      return null;
  }
}

// Accepts a code only when the same code arrives in `required` frames in a row. A frame with no
// code, or a different code, starts the count again.
export function createScanConfirmer(required = 2) {
  let last: string | null = null;
  let streak = 0;
  return (code: string | null): string | null => {
    if (code === null) {
      last = null;
      streak = 0;
      return null;
    }
    streak = code === last ? streak + 1 : 1;
    last = code;
    return streak >= required ? code : null;
  };
}
