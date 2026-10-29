import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { E2E, launcherStateFile } from "./env.ts";

// Better Auth sends the browser to /error?error=<code>&error_description=<text>. Anyone can craft
// that URL, so on both listeners the page must come from our SPA with our headers, explain known
// codes in its own words, and never show the description.

const DESCRIPTION = '<img src=x onerror="alert(1)">Call 0800 000 000 to restore your account';
const errorPath = (code: string) =>
  `/error?${new URLSearchParams({ error: code, error_description: DESCRIPTION })}`;

test.beforeAll(() => {
  const state = JSON.parse(readFileSync(launcherStateFile(), "utf8")) as { skip?: string };
  test.skip(!!state.skip, state.skip ?? "");
});

for (const [listener, origin] of [
  ["public", E2E.publicOrigin],
  ["admin", E2E.adminOrigin],
] as const) {
  test(`serves /error as the SPA with the security headers on the ${listener} listener`, async ({
    request,
  }) => {
    for (const path of ["/error", errorPath("invalid_redirect")]) {
      const response = await request.get(`${origin}${path}`, { maxRedirects: 0 });
      expect(response.status(), path).toBe(200);
      const headers = response.headers();
      expect(headers["content-type"]).toMatch(/^text\/html/);
      expect(headers["content-security-policy"]).toContain("default-src 'self'");
      expect(headers["content-security-policy"]).toContain("script-src 'self'");
      expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(headers["referrer-policy"]).toBe("no-referrer");
      expect(headers["x-content-type-options"]).toBe("nosniff");
      const html = await response.text();
      expect(html).toContain('<div id="root"></div>');
      expect(html).not.toContain("0800");
    }
  });

  test(`explains a known code and never shows error_description on the ${listener} listener`, async ({
    page,
  }) => {
    // A CSP violation or a script error would show up here.
    const problems: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(message.text());
    });
    page.on("pageerror", (error) => problems.push(error.message));
    let dialogs = 0;
    page.on("dialog", async (dialog) => {
      dialogs++;
      await dialog.dismiss();
    });

    await page.goto(`${origin}${errorPath("invalid_redirect")}`);
    await expect(page.getByRole("heading", { name: "This app cannot connect" })).toBeVisible();
    await expect(page.getByText(/address that is not registered for it/)).toBeVisible();
    await expect(page.getByText("invalid_redirect")).toBeVisible();
    await expect(page).toHaveTitle("This app cannot connect - macros");
    await expect(page.getByRole("link", { name: "Go to sign-in" })).toHaveAttribute("href", "/sign-in");

    const text = await page.locator("body").innerText();
    expect(text).not.toContain("0800");
    expect(text).not.toContain("onerror");
    await expect(page.locator("main img")).toHaveCount(0);
    expect(dialogs).toBe(0);
    expect(problems).toEqual([]);
  });
}
