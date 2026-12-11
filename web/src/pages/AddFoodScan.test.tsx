import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScanFailure } from "../lib/scanner.ts";
import { ACCOUNT, food, makeDay, NOW, TODAY, uid } from "../test/diary.ts";
import { json, mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";

// The camera and decoder are covered in lib/scanner.test.ts; here a scan is a callback.
const scan = vi.hoisted(() => ({
  options: undefined as
    | undefined
    | { onCode: (barcode: string) => void; onFailure: (failure: ScanFailure) => void },
  stop: vi.fn(),
}));
vi.mock("../lib/scanner.ts", () => ({
  startScan: (options: typeof scan.options) => {
    scan.options = options;
    return { stop: scan.stop };
  },
}));

const BARCODE = "8720182592446";
const MAYO = food({
  food_id: uid("food-mayo"),
  name: "Real Mayonnaise",
  brand: "Hellmann's",
  barcode: BARCODE,
});
const ADD_BREAKFAST = `/diary/${TODAY}/add?meal=breakfast`;

function routes(foods: unknown[]) {
  return mockFetch({
    "GET /api/account": json(ACCOUNT),
    "GET /api/foods/search": json({ foods }),
    "GET /api/foods/pairings": json({ slots: 0, foods: [] }),
    [`GET /api/diary/days/${TODAY}`]: json(makeDay(TODAY)),
  });
}

async function openScanner(user: ReturnType<typeof renderApp>["user"]) {
  await user.click(await screen.findByRole("button", { name: "Scan" }));
  expect(screen.getByRole("dialog", { name: "Scan a barcode" })).toBeInTheDocument();
}

describe("barcode scanning in Add food", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    scan.options = undefined;
  });
  afterEach(() => vi.useRealTimers());

  it("searches the scanned barcode at once and opens its one match", async () => {
    const fetch = routes([MAYO]);
    const { user } = renderApp(ADD_BREAKFAST);

    await openScanner(user);
    act(() => scan.options?.onCode(BARCODE));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Search foods")).toHaveValue(BARCODE);
    expect(await screen.findByText(`Scanned barcode ${BARCODE}. 1 food matches.`)).toBeInTheDocument();
    expect(fetch.find("GET", "/api/foods/search")[0]?.url).toBe(
      `/api/foods/search?barcode=${BARCODE}&limit=20`,
    );
    const card = await screen.findByRole("dialog");
    expect(within(card).getByText("Real Mayonnaise")).toBeInTheDocument();
    expect(within(card).getByText(/· Barcode match$/)).toBeInTheDocument();
  });

  it("offers Create a food with the barcode when nothing matches", async () => {
    routes([]);
    const { user } = renderApp(ADD_BREAKFAST);

    await openScanner(user);
    act(() => scan.options?.onCode(BARCODE));

    expect(
      await screen.findByRole("heading", { name: `No food has barcode ${BARCODE}` }),
    ).toBeInTheDocument();
    const create = screen.getByRole("link", { name: "Create a food" });
    expect(new URL(create.getAttribute("href") ?? "", "http://x").searchParams.get("barcode")).toBe(BARCODE);

    await user.click(screen.getByRole("button", { name: "Search by name" }));
    expect(screen.getByLabelText("Search foods")).toHaveValue("");
    expect(screen.getByLabelText("Search foods")).toHaveFocus();
    expect(screen.queryByRole("heading", { name: /No food has barcode/ })).not.toBeInTheDocument();
  });

  it("explains a blocked camera and returns to the search field", async () => {
    routes([]);
    const { user } = renderApp(ADD_BREAKFAST);

    await openScanner(user);
    act(() => scan.options?.onFailure("denied"));

    expect(await screen.findByRole("alert")).toHaveTextContent("The camera is blocked for macros");
    await user.click(screen.getByRole("button", { name: "Type the barcode" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Search foods")).toHaveFocus();
    expect(scan.stop).toHaveBeenCalled();
  });

  it("closes with Escape and gives focus back to Scan", async () => {
    routes([]);
    const { user } = renderApp(ADD_BREAKFAST);

    await openScanner(user);
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Scan" })).toHaveFocus();
  });
});
