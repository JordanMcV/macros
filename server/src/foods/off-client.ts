import type { normalisers } from "@macros/shared";

// Open Food Facts API v2, one product by barcode:
// https://world.openfoodfacts.org/api/v2/product/{barcode}?fields=... returns { code, product,
// status, status_verbose } (https://openfoodfacts.github.io/openfoodfacts-server/api/tutorial-off-api/).
// OFF asks for a User-Agent of the form "AppName/Version (ContactEmail)" and allows 15 product reads
// per minute per IP (https://openfoodfacts.github.io/openfoodfacts-server/api/).
export const OFF_HOST = "world.openfoodfacts.org";
export const OFF_PRODUCT_URL = `https://${OFF_HOST}/api/v2/product/`;
export const APP_VERSION = "0.1.0";
export const LOOKUP_DEADLINE_MS = 5_000;
export const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_REDIRECTS = 2;

// Only what normaliseOff reads.
export const OFF_FIELDS = [
  "code",
  "product_name",
  "product_name_en",
  "brands",
  "countries_tags",
  "nutriments",
  // Not returned by the product API on 2026-11-09 (schema 1002), but schema 1004 moves values here.
  "nutrition",
  "serving_size",
  "serving_quantity",
  "serving_quantity_unit",
  "quantity",
  "product_quantity",
  "product_quantity_unit",
  "nutrition_data_per",
  "nutrition_data_prepared_per",
  "last_modified_t",
  "rev",
] as const;

export type LookupResult =
  | { kind: "found"; product: normalisers.OffProduct }
  | { kind: "not_found" }
  | { kind: "failed"; reason: string };

export interface OffClientDeps {
  // Injected, with no default, so nothing can reach the network unless the caller wires it on purpose.
  fetch: typeof fetch;
  contact: string;
  deadlineMs?: number;
}

export function userAgent(contact: string): string {
  return `macros/${APP_VERSION} (${contact})`;
}

export function createOffClient(deps: OffClientDeps) {
  const deadline = deps.deadlineMs ?? LOOKUP_DEADLINE_MS;
  const headers = { "User-Agent": userAgent(deps.contact), Accept: "application/json" };

  return {
    // One deadline covers every hop and the body. Redirects are followed by hand, only to OFF's own
    // host over https. `admit` is asked before every request, redirects included, so a shared
    // outbound budget counts what OFF actually receives.
    async lookup(barcode: string, admit: () => boolean = () => true): Promise<LookupResult> {
      if (!/^\d{1,24}$/.test(barcode)) {
        return { kind: "failed", reason: "invalid_barcode" };
      }
      const signal = AbortSignal.timeout(deadline);
      let url = new URL(`${OFF_PRODUCT_URL}${barcode}`);
      url.searchParams.set("fields", OFF_FIELDS.join(","));
      try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
          if (!admit()) {
            return { kind: "failed", reason: "rate_limited" };
          }
          const response = await deps.fetch(url, { headers, redirect: "manual", signal });
          if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel();
            const location = response.headers.get("location");
            const next = location ? new URL(location, url) : null;
            if (next?.protocol !== "https:" || next.hostname !== OFF_HOST) {
              return { kind: "failed", reason: "redirect_to_other_host" };
            }
            url = next;
            continue;
          }
          if (response.status === 404) {
            await response.body?.cancel();
            return { kind: "not_found" };
          }
          if (!response.ok) {
            await response.body?.cancel();
            return { kind: "failed", reason: `http_${response.status}` };
          }
          return parse(await readLimited(response, MAX_RESPONSE_BYTES), barcode);
        }
        return { kind: "failed", reason: "too_many_redirects" };
      } catch (error) {
        if (error instanceof ResponseTooLarge) {
          return { kind: "failed", reason: "response_too_large" };
        }
        return { kind: "failed", reason: signal.aborted ? "timeout" : "network_error" };
      }
    },
  };
}

export type OffClient = ReturnType<typeof createOffClient>;

class ResponseTooLarge extends Error {}

async function readLimited(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    throw new ResponseTooLarge();
  }
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new ResponseTooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function parse(text: string, barcode: string): LookupResult {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "failed", reason: "invalid_json" };
  }
  if (!body || typeof body !== "object") {
    return { kind: "failed", reason: "invalid_json" };
  }
  const { status, product } = body as { status?: unknown; product?: unknown };
  if (status === 0 || product === undefined || product === null) {
    return { kind: "not_found" };
  }
  if (typeof product !== "object" || Array.isArray(product)) {
    return { kind: "failed", reason: "invalid_product" };
  }
  const code = (product as { code?: unknown }).code;
  // The normaliser keys the food by code; it must be the barcode that was asked for.
  if (code !== undefined && code !== barcode) {
    return { kind: "failed", reason: "code_mismatch" };
  }
  return { kind: "found", product: { ...(product as normalisers.OffProduct), code: barcode } };
}
