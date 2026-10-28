import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import { captureBootLocation } from "../lib/boot.ts";
import { takeUnmatchedRequests } from "./fetch.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  captureBootLocation();
  const unmatched = takeUnmatchedRequests();
  if (unmatched.length > 0) throw new Error(`Requests with no mocked route: ${unmatched.join(", ")}`);
});

// jsdom has no layout. The router's scroll restoration calls this on every navigation.
window.scrollTo = () => {};
