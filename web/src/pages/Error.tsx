import { Link } from "@tanstack/react-router";
import { Brand } from "../components/ui.tsx";
import { usePageTitle } from "../lib/title.ts";

// Better Auth sends the browser to /error?error=<code>&error_description=<text> when an
// authorization request cannot go back to the app: an unknown client, a redirect address that is
// not registered, or a request it cannot parse (oauth-provider 1.7.14, getErrorURL). The server's
// OAuth guard and consent binding add invalid_target and invalid_request. Anyone can craft this
// URL, so the page shows only its own text for known codes and never shows error_description.
interface Explanation {
  title: string;
  text: string;
}

const START_AGAIN = "Start again from the app you want to connect.";

const EXPLANATIONS: Record<string, Explanation> = {
  invalid_client: {
    title: "This app cannot connect",
    text: "macros does not know this app, or does not allow it to connect. You can connect Claude, Claude Code and ChatGPT.",
  },
  client_disabled: {
    title: "This app cannot connect",
    text: "This app is turned off on this server. Ask your household admin.",
  },
  unauthorized_client: {
    title: "This app cannot connect",
    text: "This app asked to connect in a way that macros does not allow.",
  },
  invalid_redirect: {
    title: "This app cannot connect",
    text: "The app asked macros to send you back to an address that is not registered for it. Nothing was shared.",
  },
  invalid_request: {
    title: "The request is not valid",
    text: `The app's request was incomplete or expired. ${START_AGAIN}`,
  },
  invalid_scope: {
    title: "The request is not valid",
    text: `The app asked for permissions that macros does not offer. ${START_AGAIN}`,
  },
  invalid_target: {
    title: "The request is not valid",
    text: `The app asked for access to the wrong server. ${START_AGAIN}`,
  },
  unsupported_response_type: {
    title: "The request is not valid",
    text: `The app's request was not in a form that macros accepts. ${START_AGAIN}`,
  },
  unsupported_prompt_select_account: {
    title: "The request is not valid",
    text: `The app asked to choose an account, which macros does not support. ${START_AGAIN}`,
  },
  access_denied: { title: "Access denied", text: "The request was denied. Nothing was shared with the app." },
  login_required: { title: "Sign in first", text: `Sign in to macros, then ${START_AGAIN.toLowerCase()}` },
  consent_required: {
    title: "Approval needed",
    text: `Sign in to macros and approve the app. ${START_AGAIN}`,
  },
  server_error: {
    title: "macros had a problem",
    text: "Something went wrong on the server. Try again in a minute.",
  },
  temporarily_unavailable: {
    title: "macros is busy",
    text: "The server could not answer just now. Try again in a minute.",
  },
};

const GENERIC: Explanation = {
  title: "Something went wrong",
  text: `macros could not finish this request. ${START_AGAIN}`,
};

// The code is shown as a reference for the admin, only when it looks like an OAuth error code.
const displayCode = (code: string | null) => (code && /^[a-z0-9_]{1,64}$/.test(code) ? code : undefined);

export function ErrorPage({ search }: { search: string }) {
  const code = new URLSearchParams(search).get("error");
  const explanation = (code && Object.hasOwn(EXPLANATIONS, code) ? EXPLANATIONS[code] : undefined) ?? GENERIC;
  const reference = displayCode(code);
  usePageTitle(explanation.title);

  return (
    <main className="auth-page">
      <Brand />
      <div className="stack stack--12">
        <h1>{explanation.title}</h1>
        <p className="lead">{explanation.text}</p>
        {reference && (
          <p className="small muted">
            Error code: <code>{reference}</code>
          </p>
        )}
      </div>
      <Link to="/sign-in" className="btn btn--primary btn--large btn--block">
        Go to sign-in
      </Link>
    </main>
  );
}
