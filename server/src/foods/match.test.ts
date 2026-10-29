import { normaliseSearchText } from "@macros/shared";
import { describe, expect, it } from "vitest";
import { matchFlags, queryTerms } from "./match.ts";

const candidate = (name: string, brand: string | null = null) => ({
  searchText: normaliseSearchText([name, brand ?? ""].join(" ")),
  name,
  brand,
});

describe("matchFlags", () => {
  it("matches an explicitly requested variant, and only that one", () => {
    const terms = queryTerms("unsweetened greek yogurt");
    expect(matchFlags(terms, candidate("Greek Style Yogurt Unsweetened", "Glenisk")).variant_match).toBe(
      true,
    );
    expect(matchFlags(terms, candidate("Greek Style Yogurt Sweetened", "Glenisk")).variant_match).toBe(false);
  });

  it("needs every requested variant word", () => {
    const terms = queryTerms("semi skimmed organic milk");
    expect(matchFlags(terms, candidate("Organic Semi Skimmed Milk")).variant_match).toBe(true);
    expect(matchFlags(terms, candidate("Semi Skimmed Milk")).variant_match).toBe(false);
  });

  it("has no variant match when the query names no variant", () => {
    expect(matchFlags(queryTerms("yogurt"), candidate("Greek Style Yogurt Unsweetened")).variant_match).toBe(
      false,
    );
  });

  it("matches a brand only when every brand word is in the query", () => {
    expect(
      matchFlags(queryTerms("brennans wholemeal"), candidate("Wholemeal Bread", "Brennans")).brand_match,
    ).toBe(true);
    expect(matchFlags(queryTerms("wholemeal"), candidate("Wholemeal Bread", "Brennans")).brand_match).toBe(
      false,
    );
    expect(matchFlags(queryTerms("coca cola zero"), candidate("Zero Sugar", "Coca-Cola")).brand_match).toBe(
      true,
    );
    expect(matchFlags(queryTerms("cola zero"), candidate("Zero Sugar", "Coca-Cola")).brand_match).toBe(false);
    expect(matchFlags(queryTerms("anything"), candidate("Wholemeal Bread")).brand_match).toBe(false);
  });

  it("matches a pack size written either way", () => {
    expect(matchFlags(queryTerms("coke zero 330ml"), candidate("Coke Zero 330 ml")).pack_size_match).toBe(
      true,
    );
    expect(matchFlags(queryTerms("coke zero 330 ml"), candidate("Coke Zero 330ml")).pack_size_match).toBe(
      true,
    );
    expect(matchFlags(queryTerms("coke zero 330ml"), candidate("Coke Zero 1.5 l")).pack_size_match).toBe(
      false,
    );
    expect(matchFlags(queryTerms("coke zero"), candidate("Coke Zero 330ml")).pack_size_match).toBe(false);
  });

  it("keeps decimal pack sizes whole and compares them in grams or millilitres", () => {
    expect(matchFlags(queryTerms("coke 1.5 l"), candidate("Coke 5 l")).pack_size_match).toBe(false);
    expect(matchFlags(queryTerms("coke 1.5 l"), candidate("Coke 1.5L")).pack_size_match).toBe(true);
    expect(matchFlags(queryTerms("coke 1,5l"), candidate("Coke 1500 ml")).pack_size_match).toBe(true);
    expect(matchFlags(queryTerms("6 x 330 ml"), candidate("Coke 330ml can")).pack_size_match).toBe(true);
    expect(matchFlags(queryTerms("oats 1kg"), candidate("Oats 1000 g")).pack_size_match).toBe(true);
    expect(matchFlags(queryTerms("cola 50cl"), candidate("Cola 500ml")).pack_size_match).toBe(true);
  });

  it("does not match a plain variant against a qualified one", () => {
    expect(matchFlags(queryTerms("skimmed milk"), candidate("Semi Skimmed Milk")).variant_match).toBe(false);
    expect(matchFlags(queryTerms("skimmed milk"), candidate("Skimmed Milk")).variant_match).toBe(true);
    expect(matchFlags(queryTerms("semi skimmed milk"), candidate("Skimmed Milk")).variant_match).toBe(false);
    expect(matchFlags(queryTerms("semi-skimmed milk"), candidate("Semi Skimmed Milk")).variant_match).toBe(
      true,
    );
    expect(
      matchFlags(queryTerms("reduced sugar ketchup"), candidate("Sugar Free Ketchup")).variant_match,
    ).toBe(false);
    expect(matchFlags(queryTerms("sugar free ketchup"), candidate("Ketchup Sugar Free")).variant_match).toBe(
      true,
    );
    expect(matchFlags(queryTerms("low fat yogurt"), candidate("Fat Free Yogurt")).variant_match).toBe(false);
  });
});
