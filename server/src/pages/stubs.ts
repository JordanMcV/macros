// Minimal unstyled pages that the OAuth flow cannot work without. Replaced in 1.11 by the web shell
// built from the approved design. Keep them small; do not add features here.
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { Auth } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { oauthClient } from "../db/schema.ts";

type Body = HtmlEscapedString | Promise<HtmlEscapedString>;

function page(title: string, body: Body, script = "") {
  return html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="referrer" content="no-referrer" />
    <title>${title} - macros</title>
  </head>
  <body>
    <h1>${title}</h1>
    ${body}
    <p id="status" role="status"></p>
    <script type="module">${raw(script)}</script>
  </body>
</html>`;
}

const helpers = `
const status = (text) => { document.getElementById("status").textContent = text; };
const postJson = async (path, body) => {
  const res = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error_description || data.error || res.statusText);
  return data;
};
const oauthQuery = () => (location.search.includes("sig=") ? location.search.slice(1) : undefined);
`;

export function signInStub() {
  return page(
    "Sign in",
    html`<button id="signin" type="button">Sign in with a passkey</button>`,
    `${helpers}
document.getElementById("signin").addEventListener("click", async () => {
  try {
    const options = await (await fetch("/passkey/generate-authenticate-options", { credentials: "same-origin" })).json();
    const credential = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
    const result = await postJson("/passkey/verify-authentication", { response: credential.toJSON(), oauth_query: oauthQuery() });
    if (result.url) location.href = result.url;
    else status("Signed in.");
  } catch (error) {
    status(error.message);
  }
});`,
  );
}

const SCOPE_DESCRIPTIONS: Record<string, string> = {
  "macros:read": "Read your diary, foods, goals, and reports.",
  "macros:write": "Add, change, and delete diary entries. Includes read access.",
  offline_access: "Stay connected without asking you again.",
};

const isLoopback = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname);

// Renders only a query that Better Auth signed and that has not expired. Better Auth checks the
// signature again when the decision is posted to /oauth2/consent.
export async function consentStub(c: Context, deps: { config: Config; db: Db; auth: Auth }) {
  if (!(await verifyOAuthQueryParams(new URL(c.req.url).search.slice(1), deps.config.BETTER_AUTH_SECRET))) {
    return c.html(
      page(
        "Link expired",
        html`<p>This consent link is invalid or has expired. Start again from the app.</p>`,
      ),
      400,
    );
  }
  const session = await deps.auth.api.getSession({ headers: c.req.raw.headers });
  if (!session)
    return c.html(page("Sign in first", html`<p>Your session has ended. Start again from the app.</p>`), 401);

  const clientId = c.req.query("client_id") ?? "";
  const redirectUri = c.req.query("redirect_uri") ?? "";
  if (!URL.canParse(clientId) || !URL.canParse(redirectUri)) {
    return c.html(page("Invalid request", html`<p>The request is missing its client or redirect.</p>`), 400);
  }
  const clientHost = new URL(clientId).host;
  const redirect = new URL(redirectUri);
  const [client] = await deps.db
    .select({ name: oauthClient.name })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId));
  const scopes = (c.req.query("scope") ?? "").split(" ").filter(Boolean);

  return c.html(
    page(
      "Connect an app",
      html`<p><strong>${clientHost}</strong> asks for access to your macros diary.
          ${client?.name ? html`It calls itself “${client.name}”.` : ""}</p>
        <p>After you approve, your browser returns to <strong>${redirect.host}</strong>.</p>
        ${
          isLoopback(redirect.hostname)
            ? html`<p>This app returns to a program on your own computer. Approve only if you started this connection yourself.</p>`
            : ""
        }
        <ul>
          ${scopes.map((scope) => html`<li>${SCOPE_DESCRIPTIONS[scope] ?? "Unknown permission."} <code>${scope}</code></li>`)}
        </ul>
        <p>Diary data that this app reads is sent to its provider (${clientHost}). That provider's terms then apply to it.</p>
        <button id="approve" type="button">Approve</button>
        <button id="deny" type="button">Deny</button>`,
      `${helpers}
const decide = async (accept) => {
  try {
    location.href = (await postJson("/oauth2/consent", { accept, oauth_query: oauthQuery() })).url;
  } catch (error) {
    status(error.message);
  }
};
document.getElementById("approve").addEventListener("click", () => decide(true));
document.getElementById("deny").addEventListener("click", () => decide(false));`,
    ),
  );
}
