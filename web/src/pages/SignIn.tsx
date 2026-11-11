import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { api } from "../api/client.ts";
import { isApiError } from "../api/http.ts";
import { KeyIcon, LinkIcon } from "../components/icons.tsx";
import { Brand, ErrorMessage } from "../components/ui.tsx";
import { browser } from "../lib/browser.ts";
import { describeError } from "../lib/errors.ts";
import { clientLabel, oauthQueryFrom } from "../lib/oauth.ts";
import { usePageTitle } from "../lib/title.ts";
import { getAssertion } from "../lib/webauthn.ts";

// Only same-origin paths, so a crafted link cannot send the user elsewhere after sign-in.
export const safeNext = (next: unknown) =>
  typeof next === "string" && next.startsWith("/") && !next.startsWith("//") ? next : "/diary";

// Better Auth answers 400 or 401 when it does not know the credential or the assertion fails.
function signInError(error: unknown) {
  if (isApiError(error, 400) || isApiError(error, 401)) {
    return "macros did not accept this passkey. Try another one, or ask your household admin for help.";
  }
  return describeError(error, { cancelled: "The passkey prompt closed before sign-in finished. Try again." });
}

export function SignInPage({ search, next }: { search: string; next?: string }) {
  usePageTitle("Sign in");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const oauthQuery = oauthQueryFrom(search);
  const appName = oauthQuery ? clientLabel(new URLSearchParams(oauthQuery).get("client_id")) : undefined;

  const signIn = useMutation({
    mutationFn: async () => {
      const options = await api.signInOptions();
      // The server refuses an assertion without user verification. Better Auth's options say
      // "preferred", which lets an authenticator skip the PIN or biometric.
      const response = await getAssertion({ ...options, userVerification: "required" });
      return api.signIn(response, oauthQuery);
    },
    onSuccess: async (result) => {
      if (result.url) {
        browser.assign(result.url);
        return;
      }
      queryClient.removeQueries();
      await navigate({ to: safeNext(next) });
    },
  });

  return (
    <main className="auth-page">
      <Brand />

      {appName && (
        <div role="note" className="banner">
          <LinkIcon color="#0E7A6B" />
          <div>
            <span className="banner__title">{appName} wants to connect</span>
            <span className="banner__text">
              Sign in first. You choose what {appName} can do on the next screen.
            </span>
          </div>
        </div>
      )}

      <div className="stack">
        <h1>Sign in</h1>
        <p className="lead">Use the passkey you saved on this device or in your password manager.</p>
      </div>

      <div className="stack stack--12">
        <button
          type="button"
          className="btn btn--primary btn--large btn--block"
          onClick={() => signIn.mutate()}
          disabled={signIn.isPending}
          aria-busy={signIn.isPending}
        >
          <KeyIcon />
          {signIn.isPending ? "Waiting for your passkey…" : "Sign in with a passkey"}
        </button>
        <ErrorMessage>{signIn.isError && signInError(signIn.error)}</ErrorMessage>
      </div>

      <div className="page-footer">
        <strong>No passkey on this device?</strong>
        Sign in on a device that has one, then open Account and create a device link. New to macros? Ask your
        household admin for an invite.
      </div>
    </main>
  );
}
