import { normaliseSearchText } from "@macros/shared";
import { describe, expect, it } from "vitest";
import { matchFlags, queryTerms } from "./match.ts";

const candidate = (name: string, brand: string | null = null, source = "off") => ({
  searchText: normaliseSearchText([name, brand ?? ""].join(" ")),
  name,
  brand,
  source,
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

  it("matches a stated count exactly, and a bare size against any count", () => {
    expect(matchFlags(queryTerms("6 x 330 ml"), candidate("Coke Zero 6 x 330ml")).pack_size_match).toBe(true);
    expect(matchFlags(queryTerms("6x330ml"), candidate("Coke Zero 6 × 330 ml")).pack_size_match).toBe(true);
    expect(matchFlags(queryTerms("6 x 330 ml"), candidate("Coke Zero 12 x 330ml")).pack_size_match).toBe(
      false,
    );
    expect(matchFlags(queryTerms("6 x 330 ml"), candidate("Coke Zero 330ml can")).pack_size_match).toBe(
      false,
    );
    expect(matchFlags(queryTerms("coke 330 ml"), candidate("Coke Zero 12 x 330ml")).pack_size_match).toBe(
      true,
    );
    expect(matchFlags(queryTerms("coke 330 ml"), candidate("Coke Zero 330ml can")).pack_size_match).toBe(
      true,
    );
  });

  it.each(["330\u2013500 ml", "330-500 ml", "330 ml - 500 ml", "330 \u2014 500ml", "1-5 l", "1 \u2212 5 l"])(
    "never matches either end of the range %j",
    (range) => {
      for (const query of ["330 ml", "500 ml", "1 l", "5 l"]) {
        expect(matchFlags(queryTerms(query), candidate(`Juice ${range}`)).pack_size_match).toBe(false);
      }
      expect(matchFlags(queryTerms(`juice ${range}`), candidate("Juice 330 ml")).pack_size_match).toBe(false);
    },
  );

  it("parses name and brand separately, so their join makes no size", () => {
    expect(
      matchFlags(queryTerms("chocolate 5 l"), candidate("Chocolate Bar 5", "Lindt")).pack_size_match,
    ).toBe(false);
    expect(
      matchFlags(queryTerms("chocolate 100 g"), candidate("Chocolate Bar 100g", "Lindt")).pack_size_match,
    ).toBe(true);
    const long = `${"Very long product description ".repeat(10)}100g`;
    expect(matchFlags(queryTerms("100 g"), candidate(long, "Brand 100g")).pack_size_match).toBe(true);
  });
});

describe("generic_match", () => {
  const generic = (query: string, name: string, source = "cofid") =>
    matchFlags(queryTerms(query), candidate(name, null, source)).generic_match;

  it("matches a CoFID food whose head the query names, with plurals folded", () => {
    expect(generic("onion", "Onions, raw")).toBe(true);
    expect(generic("onions", "Onions, baked")).toBe(true);
    expect(generic("tomato", "Tomatoes, cherry, raw")).toBe(true);
    expect(generic("greek yogurt", "Yogurt, Greek style, plain")).toBe(true);
    expect(generic("raspberry", "Raspberries, raw")).toBe(true);
    expect(generic("peach", "Peaches, raw")).toBe(true);
  });

  it("needs every query word in the name and every head word in the query", () => {
    expect(generic("onion rings", "Onions, raw")).toBe(false);
    expect(generic("onion", "Onion bhajis, retail")).toBe(false);
    expect(generic("red onion", "Onions, raw")).toBe(false);
  });

  it("folds -ies, -ie, and -y plurals to one stem, and keeps -ss, -us, and -is words whole", () => {
    expect(generic("chilli", "Chillies, raw")).toBe(true);
    expect(generic("cookie", "Cookies, chocolate chip")).toBe(true);
    expect(generic("berry", "Berries, mixed, frozen")).toBe(true);
    expect(generic("hummus", "Hummus")).toBe(true);
    expect(generic("couscous", "Couscous, plain, cooked")).toBe(true);
  });

  it("matches CoFID foods and the user's custom foods, never OFF products", () => {
    expect(generic("onion", "Onions, raw", "off")).toBe(false);
    expect(generic("onion", "Onion", "custom")).toBe(true);
    expect(generic("onion", "Onion soup", "custom")).toBe(false);
  });
});
