import { describe, expect, it } from "vitest";
import { MAX_EXCHANGE_MS, refuseIfExchangeTooSlow } from "./exchange-clock.ts";
import { withAuthRequest } from "./request-context.ts";

describe("refuseIfExchangeTooSlow", () => {
  it("allows an exchange within the limit and refuses one that ran longer", () => {
    withAuthRequest(() => {
      expect(() => refuseIfExchangeTooSlow(Date.now() + MAX_EXCHANGE_MS - 1000)).not.toThrow();
      expect(() => refuseIfExchangeTooSlow(Date.now() + MAX_EXCHANGE_MS + 1000)).toThrow(
        expect.objectContaining({ body: expect.objectContaining({ error: "invalid_grant" }) }),
      );
    });
  });

  it("does nothing outside a request", () => {
    expect(() => refuseIfExchangeTooSlow(Date.now() + 10 * MAX_EXCHANGE_MS)).not.toThrow();
  });
});
