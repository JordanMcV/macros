import { normalisers } from "@macros/shared";
import { and, eq } from "drizzle-orm";
import type { Config } from "../config.ts";
import { foods } from "../db/schema.ts";
import { FixedWindowCounter } from "../http/rate.ts";
import { log } from "../log.ts";
import type { Executor } from "../repository/index.ts";
import { mergeSyncedFood } from "../repository/synced.ts";
import { createOffClient, type OffClient } from "./off-client.ts";

export const LOOKUPS_PER_USER_PER_HOUR = 30;
// Below OFF's 15 product reads per minute per IP, across all users.
export const LOOKUPS_PER_MINUTE = 10;
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export type LookupOutcome = "stored" | "known" | "not_found" | "rejected" | "limited" | "failed";

export interface BarcodeLookup {
  lookup(userId: string, barcode: string): Promise<LookupOutcome>;
}

// On a barcode search miss, asks Open Food Facts once, normalises the product, and merges it into
// the catalogue as a synced food (SDD 11.1, plan step 2.10). A barcode the catalogue already holds is
// not looked up again; the delta sync keeps it current.
export function createBarcodeLookup(deps: {
  db: Executor;
  client: OffClient;
  counter?: FixedWindowCounter;
}): BarcodeLookup {
  const counter = deps.counter ?? new FixedWindowCounter();
  return {
    async lookup(userId, barcode) {
      const logContext = { barcode };
      const [known] = await deps.db
        .select({ id: foods.id })
        .from(foods)
        .where(and(eq(foods.kind, "synced"), eq(foods.source, "off"), eq(foods.barcode, barcode)))
        .limit(1);
      if (known) {
        return "known";
      }
      if (
        !counter.hit(`off-lookup:user:${userId}`, LOOKUPS_PER_USER_PER_HOUR, HOUR_MS).ok ||
        !counter.hit("off-lookup:all", LOOKUPS_PER_MINUTE, MINUTE_MS).ok
      ) {
        log.warn("[Foods] Barcode lookup rate limit reached", logContext);
        return "limited";
      }
      const result = await deps.client.lookup(barcode);
      if (result.kind === "not_found") {
        return "not_found";
      }
      if (result.kind === "failed") {
        log.warn("[Foods] Barcode lookup failed", { ...logContext, reason: result.reason });
        return "failed";
      }
      const normalised = normalisers.normaliseOff(result.product);
      if (normalised.kind === "rejection") {
        log.warn("[Foods] Barcode lookup product rejected", {
          ...logContext,
          reason: normalised.reason,
          detail: normalised.detail,
        });
        return "rejected";
      }
      const merged = await mergeSyncedFood(deps.db, normalised);
      log.info("[Foods] Barcode lookup stored a product", {
        ...logContext,
        food_id: merged.id,
        outcome: merged.outcome,
        in_scope: normalised.in_scope,
      });
      return "stored";
    },
  };
}

// Disabled (undefined) unless OFF_USER_AGENT_CONTACT is set. `fetch` is passed in so tests and
// development never reach the network by accident.
export function barcodeLookupFromConfig(
  config: Pick<Config, "OFF_USER_AGENT_CONTACT">,
  db: Executor,
  fetchImpl: typeof fetch,
): BarcodeLookup | undefined {
  if (!config.OFF_USER_AGENT_CONTACT) {
    return undefined;
  }
  return createBarcodeLookup({
    db,
    client: createOffClient({ fetch: fetchImpl, contact: config.OFF_USER_AGENT_CONTACT }),
  });
}
