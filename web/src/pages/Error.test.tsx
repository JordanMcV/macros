import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { mockFetch } from "../test/fetch.ts";
import { renderApp } from "../test/render.tsx";

describe("error page", () => {
  it("explains a known Better Auth code and links back to sign-in", async () => {
    const fetch = mockFetch({});
    renderApp("/error?error=invalid_redirect&error_description=invalid+redirect+uri");

    expect(await screen.findByRole("heading", { name: "This app cannot connect" })).toBeInTheDocument();
    expect(screen.getByText(/address that is not registered for it/)).toBeInTheDocument();
    expect(screen.getByText("invalid_redirect")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to sign-in" })).toHaveAttribute("href", "/sign-in");
    expect(document.title).toBe("This app cannot connect - macros");
    expect(fetch.calls).toHaveLength(0);
  });

  it.each([
    ["invalid_client", "This app cannot connect"],
    ["invalid_target", "The request is not valid"],
    ["access_denied", "Access denied"],
    ["server_error", "macros had a problem"],
  ])("has its own text for %s", async (code, title) => {
    mockFetch({});
    renderApp(`/error?error=${code}`);

    expect(await screen.findByRole("heading", { name: title })).toBeInTheDocument();
  });

  it("shows a generic message for an unknown code", async () => {
    mockFetch({});
    renderApp("/error?error=something_new");

    expect(await screen.findByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
    expect(screen.getByText("something_new")).toBeInTheDocument();
  });

  it.each(["/error", "/error?error="])("shows the generic message and no code for %s", async (path) => {
    mockFetch({});
    renderApp(path);

    expect(await screen.findByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
    expect(screen.getByText(/macros could not finish this request/)).toBeInTheDocument();
    expect(screen.queryByText(/Error code/)).not.toBeInTheDocument();
    expect(document.querySelector("code")).toBeNull();
  });

  it("never shows error_description, as HTML or as text", async () => {
    mockFetch({});
    const description = '<img src=x onerror="alert(1)">Call 0800 000 000 to restore your account';
    renderApp(`/error?error=invalid_client&error_description=${encodeURIComponent(description)}`);

    await screen.findByRole("heading", { name: "This app cannot connect" });
    expect(document.querySelector("img")).toBeNull();
    expect(document.body.textContent).not.toContain("0800");
    expect(document.body.textContent).not.toContain("onerror");
  });

  it("hides a code that does not look like an OAuth error code", async () => {
    mockFetch({});
    renderApp(`/error?error=${encodeURIComponent("Visit evil.example now")}`);

    expect(await screen.findByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("evil.example");
    expect(screen.queryByText(/Error code/)).not.toBeInTheDocument();
  });

  it("ignores inherited object keys as codes", async () => {
    mockFetch({});
    renderApp("/error?error=constructor");

    expect(await screen.findByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
  });
});
