import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect } from "react";
import { api } from "../api/client.ts";
import { isApiError } from "../api/http.ts";
import { EyeIcon, PencilIcon, RefreshIcon } from "../components/icons.tsx";
import { Brand, Details, ErrorMessage, Loading, WarningNotice } from "../components/ui.tsx";
import { browser } from "../lib/browser.ts";
import { describeError } from "../lib/errors.ts";
import { canWrite, clientLabel, hostOf, isLoopback, oauthQueryFrom } from "../lib/oauth.ts";
import { usePageTitle } from "../lib/title.ts";

const SCOPE_ICON = { "macros:read": EyeIcon, "macros:write": PencilIcon, offline_access: RefreshIcon };

const scopeText = (scope: string) =>
  ({
    "macros:read": "Read your diary, goals and reports, and search foods",
    "macros:write": "Add, change and delete diary entries, and create your own foods",
    offline_access: "Stay connected until you disconnect it",
  })[scope] ?? `Use the permission “${scope}”`;

// macros:write implies read (SDD 9.3), so a write grant always shows the read line too.
function visibleScopes(scopes: string[]) {
  const set = new Set(scopes);
  if (canWrite(scopes)) set.add("macros:read");
  return ["macros:read", "macros:write", "offline_access"]
    .filter((scope) => set.has(scope))
    .concat(scopes.filter((scope) => !(scope in SCOPE_ICON)));
}

function Expired({ children }: { children: string }) {
  return (
    <main className="auth-page">
      <Brand />
      <div className="stack">
        <h1>This request has ended</h1>
        <p className="lead">{children}</p>
      </div>
    </main>
  );
}

export function ConsentPage({ search }: { search: string }) {
  usePageTitle("Connect an app");
  const oauthQuery = oauthQueryFrom(search);
  const request = useQuery({
    queryKey: ["consent", oauthQuery],
    queryFn: () => api.consentRequest(oauthQuery ?? ""),
    enabled: !!oauthQuery,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const decide = useMutation({
    mutationFn: (accept: boolean) => api.decideConsent(accept, oauthQuery ?? ""),
    onSuccess: (result) => browser.assign(result.url),
  });

  // The session ended between sign-in and consent. Sign-in continues the same request, so it gets
  // the signed query exactly as it arrived.
  const sessionEnded = isApiError(request.error, 401);
  useEffect(() => {
    if (sessionEnded && oauthQuery) browser.assign(`/sign-in?${oauthQuery}`);
  }, [sessionEnded, oauthQuery]);

  if (!oauthQuery)
    return <Expired>The link is incomplete. Start again from the app you want to connect.</Expired>;
  if (isApiError(request.error, 400)) {
    return (
      <Expired>
        This request has expired or is no longer valid. Start again from the app you want to connect.
      </Expired>
    );
  }
  if (request.isError && !sessionEnded) {
    return (
      <main className="auth-page auth-page--consent">
        <div className="stack stack--12">
          <h1>Connect an app</h1>
          <ErrorMessage>{describeError(request.error)}</ErrorMessage>
          <button
            type="button"
            className="btn btn--medium"
            disabled={request.isFetching}
            onClick={() => request.refetch()}
          >
            Retry
          </button>
        </div>
      </main>
    );
  }
  if (!request.data) {
    return (
      <main className="auth-page auth-page--consent">
        <Loading />
      </main>
    );
  }

  const { client, redirect_uri: redirectUri, scopes, user, provider } = request.data;
  const name = clientLabel(client.id, client.name);
  // A redirect URL means the decision is made, even while the browser is still leaving the page.
  const busy = decide.isPending || decide.isSuccess;

  return (
    <main className="auth-page auth-page--consent">
      <div className="stack">
        <h1>Connect {name} to your diary</h1>
        <p className="lead">Signed in as {user.name}. Check the details before you approve.</p>
      </div>

      <Details
        rows={[
          ["App", <strong key="app">{name}</strong>],
          ["Published by", hostOf(client.id) ?? client.id],
          ["Sends you back to", hostOf(redirectUri) ?? redirectUri],
        ]}
      />

      {isLoopback(redirectUri) && (
        <WarningNotice>
          This app sends you back to a program on your own computer. Approve only if you started this
          connection yourself.
        </WarningNotice>
      )}

      <section aria-labelledby="scopes-title" className="stack stack--12">
        <h2 id="scopes-title">{name} will be able to</h2>
        <ul className="scopes">
          {visibleScopes(scopes).map((scope) => {
            const Icon = SCOPE_ICON[scope as keyof typeof SCOPE_ICON] ?? EyeIcon;
            return (
              <li key={scope}>
                <Icon color="#0E7A6B" />
                {scopeText(scope)}
              </li>
            );
          })}
        </ul>
      </section>

      <WarningNotice>
        Diary data that macros returns to {name} goes to {provider ?? hostOf(client.id) ?? "its provider"},
        under your {name} account terms.
      </WarningNotice>

      <div className="consent-actions">
        <button
          type="button"
          className="btn btn--primary btn--large btn--block"
          disabled={busy}
          aria-busy={decide.isPending && decide.variables}
          onClick={() => decide.mutate(true)}
        >
          Approve
        </button>
        <button
          type="button"
          className="btn btn--medium btn--block"
          disabled={busy}
          aria-busy={decide.isPending && !decide.variables}
          onClick={() => decide.mutate(false)}
        >
          Deny
        </button>
        <ErrorMessage>
          {decide.isError &&
            describeError(decide.error, {
              invalid_request: "This request has expired. Start again from the app you want to connect.",
            })}
        </ErrorMessage>
        <p className="small muted">
          You can disconnect {name} at any time from <Link to="/account">Account</Link>, Connected apps.
        </p>
      </div>
    </main>
  );
}
