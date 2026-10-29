import { afterEach, describe, expect, it } from "vitest";
import {
  exchangeTooSlow,
  MAX_EXCHANGE_MS,
  refuseIfExchangeTooSlow,
  setExchangeClock,
} from "./exchange-clock.ts";
import { withAuthRequest } from "./request-context.ts";

describe("exchange clock", () => {
  afterEach(() => setExchangeClock(() => Date.now()));

  it("allows an exchange within the limit and refuses one that ran longer", () => {
    withAuthRequest(() => {
      setExchangeClock(() => Date.now() + MAX_EXCHANGE_MS - 1000);
      expect(() => refuseIfExchangeTooSlow()).not.toThrow();
      setExchangeClock(() => Date.now() + MAX_EXCHANGE_MS + 1000);
      expect(exchangeTooSlow()).toBe(true);
      expect(() => refuseIfExchangeTooSlow()).toThrow(
        expect.objectContaining({ body: expect.objectContaining({ error: "invalid_grant" }) }),
      );
    });
  });

  it("does nothing outside a request", () => {
    setExchangeClock(() => Date.now() + 10 * MAX_EXCHANGE_MS);
    expect(exchangeTooSlow()).toBe(false);
  });
});
