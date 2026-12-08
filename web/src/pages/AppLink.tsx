import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../api/client.ts";
import { Brand, Details, ErrorMessage, WarningNotice } from "../components/ui.tsx";
import { browser } from "../lib/browser.ts";
import { describeError } from "../lib/errors.ts";
import { queries } from "../lib/queries.ts";
import { withStepUp } from "../lib/stepUp.ts";
import { usePageTitle } from "../lib/title.ts";

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const STATE = /^[A-Za-z0-9._~-]{1,128}$/;

// The iPhone app opens this page in a sign-in sheet with its PKCE challenge and its state. After a
// step-up, the server issues a one-time code and the page hands it to the app's URL scheme.
export function AppLinkPage({ search }: { search: string }) {
  usePageTitle("Link the iPhone app");
  const params = new URLSearchParams(search);
  const challenge = params.get("challenge") ?? "";
  const state = params.get("state") ?? "";
  const account = useQuery(queries.account);
  const link = useMutation({
    mutationFn: () =>
      withStepUp("app_link.create", undefined, (stepUp) => api.createAppLinkCode(challenge, state, stepUp)),
    onSuccess: (result) => browser.assign(result.redirect),
  });

  if (!CHALLENGE.test(challenge) || !STATE.test(state)) {
    return (
      <main className="auth-page">
        <Brand />
        <div className="stack">
          <h1>This link is incomplete</h1>
          <p className="lead">Start again from the macros app on your iPhone.</p>
        </div>
      </main>
    );
  }

  // A redirect means the code is issued, even while the browser is still leaving the page.
  const busy = link.isPending || link.isSuccess;
  return (
    <main className="auth-page auth-page--consent">
      <div className="stack">
        <h1>Link the iPhone app</h1>
        {account.data && <p className="lead">Signed in as {account.data.display_name}.</p>}
      </div>

      <Details
        rows={[
          ["App", <strong key="app">macros for iPhone</strong>],
          ["Access", "Read and change your diary, and add Apple Health activity"],
        ]}
      />

      <WarningNotice>
        Continue only if you started this from the macros app on your own iPhone. Anyone who has the app you
        link can read and change your diary.
      </WarningNotice>

      <div className="consent-actions">
        <button
          type="button"
          className="btn btn--primary btn--large btn--block"
          disabled={busy}
          aria-busy={link.isPending}
          onClick={() => link.mutate()}
        >
          Link iPhone
        </button>
        <ErrorMessage>
          {link.isError &&
            describeError(link.error, {
              cancelled: "The passkey prompt closed, so nothing changed. Try again.",
              app_token_limit:
                "You already have 3 linked iPhones. Disconnect one in Account, then start again from the app.",
            })}
        </ErrorMessage>
        <p className="small muted">
          You can disconnect the app at any time from <Link to="/account">Account</Link>, Connected apps.
        </p>
      </div>
    </main>
  );
}
