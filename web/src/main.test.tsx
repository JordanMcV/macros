import { afterEach, describe, expect, it, vi } from "vitest";
import { bootLinkCode } from "./lib/boot.ts";

const rendered = vi.hoisted(() => ({ href: "" }));

// Stands in for React: records the address bar at the moment main.tsx starts the first render.
vi.mock("react-dom/client", () => ({
  createRoot: () => ({
    render: () => {
      rendered.href = window.location.href;
    },
  }),
}));

describe("main", () => {
  afterEach(() => document.getElementById("root")?.remove());

  it("takes the link code out of the URL before the first render and keeps it in memory", async () => {
    window.history.replaceState(null, "", "/link#code=secret-code");
    document.body.innerHTML = '<div id="root"></div>';

    await import("./main.tsx");

    expect(rendered.href).toBe(`${window.location.origin}/link`);
    expect(window.location.hash).toBe("");
    expect(bootLinkCode()).toBe("secret-code");
  });
});
