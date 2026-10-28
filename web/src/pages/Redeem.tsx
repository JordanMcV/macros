import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { api } from "../api/client.ts";
import type { LinkKind, LinkStartResponse } from "../api/contract.ts";
import { isApiError } from "../api/http.ts";
import { Brand, Details, ErrorMessage, Loading, SuccessMessage, WarningNotice } from "../components/ui.tsx";
import { describeError } from "../lib/errors.ts";
import { formatDate } from "../lib/format.ts";
import { usePageTitle } from "../lib/title.ts";
import { createCredential } from "../lib/webauthn.ts";

// Every link kind shares the invite design. Device, recovery, and bootstrap links have no design of
// their own; they reuse this layout with their own copy.
interface Copy {
  title: string;
  lead: (link: LinkStartResponse) => string;
  nameLabel: string;
  expiryLabel: string;
  warning?: string;
  footer: string;
  invalid: string;
}

const admin = (link: LinkStartResponse) => link.issuer_name ?? "Your household admin";

const COPY: Record<LinkKind, Copy> = {
  invite: {
    title: "Join the household diary",
    lead: (link) =>
      `${admin(link)} invited you. Your diary is private: other household members cannot see it.`,
    nameLabel: "Name",
    expiryLabel: "Invite expires",
    footer: "This invite works once. If it has expired, ask the admin for a new one.",
    invalid: "This invite has expired or was already used. Ask the admin for a new one.",
  },
  device: {
    title: "Add a passkey",
    lead: (link) => `Create a new passkey for ${link.name} on this device or in your password manager.`,
    nameLabel: "Account",
    expiryLabel: "Link expires",
    footer: "This link works once. If it has expired, create a new one from Account.",
    invalid: "This link has expired or was already used. Create a new one from Account.",
  },
  recovery: {
    title: "Reset your access",
    lead: (link) => `${admin(link)} created this recovery link for you.`,
    nameLabel: "Account",
    expiryLabel: "Link expires",
    warning:
      "Your new passkey replaces all your old passkeys. macros signs you out everywhere and disconnects your apps. Your diary stays.",
    footer: "This link works once. If it has expired, ask the admin for a new one.",
    invalid: "This recovery link has expired or was already used. Ask the admin for a new one.",
  },
  bootstrap: {
    title: "Set up macros",
    lead: () => "Create the passkey for the first admin account. You then invite the rest of the household.",
    nameLabel: "Account",
    expiryLabel: "Link expires",
    footer: "This link works once, and only on the tailnet address.",
    invalid: "This setup link has expired or was already used. Restart the server to get a new one.",
  },
};

const UNKNOWN_INVALID =
  "This link has expired or was already used. Ask the person who sent it for a new one.";

// The code travels in the fragment, so it never reaches a server log or a Referer header. Read it
// once, then remove it from the address bar and the history entry.
function useFragmentCode() {
  const [code] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get("code"));
  useEffect(() => {
    if (window.location.hash) {
      window.history.replaceState(
        window.history.state,
        "",
        window.location.pathname + window.location.search,
      );
    }
  }, []);
  return code;
}

function Layout({ children }: { children: ReactNode }) {
  return (
    <main className="auth-page">
      <Brand />
      {children}
    </main>
  );
}

function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Layout>
      <div className="stack">
        <h1>{title}</h1>
        <ErrorMessage>{children}</ErrorMessage>
      </div>
    </Layout>
  );
}

export function RedeemPage() {
  const code = useFragmentCode();
  const start = useQuery({
    queryKey: ["link", code],
    queryFn: () => api.startLink(code ?? ""),
    enabled: !!code,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });
  const copy = start.data ? COPY[start.data.kind] : undefined;
  usePageTitle(copy?.title ?? "Open a link");

  const redeem = useMutation({
    mutationFn: async (token: string) => {
      const { token: challengeToken, options } = await api.linkOptions(token);
      return api.verifyLink(challengeToken, await createCredential(options));
    },
  });

  if (!code) return <Problem title="Open a link">This link is incomplete. Open the full link again.</Problem>;
  if (start.isError) {
    const expired = isApiError(start.error, 404);
    return <Problem title="Open a link">{expired ? UNKNOWN_INVALID : describeError(start.error)}</Problem>;
  }
  if (!start.data || !copy) {
    return (
      <Layout>
        <Loading label="Checking the link" />
      </Layout>
    );
  }

  const link = start.data;

  if (redeem.isSuccess) {
    // A device link usually comes from Account in this same browser, where the session still holds.
    const backToAccount = link.kind === "device";
    return (
      <Layout>
        <div className="stack">
          <h1>Passkey created</h1>
          <SuccessMessage>
            {backToAccount ? "Your new passkey is ready." : "Your passkey is ready. Sign in with it now."}
          </SuccessMessage>
        </div>
        <Link to={backToAccount ? "/account" : "/sign-in"} className="btn btn--primary btn--large btn--block">
          {backToAccount ? "Back to Account" : "Sign in"}
        </Link>
      </Layout>
    );
  }

  const linkGone =
    isApiError(redeem.error, 409) &&
    (redeem.error.code === "invalid_link" || redeem.error.code === "bootstrap_closed");

  return (
    <Layout>
      <div className="stack">
        <h1>{copy.title}</h1>
        <p className="lead">{copy.lead(link)}</p>
      </div>

      <Details
        rows={[
          [copy.nameLabel, link.name],
          ...(link.expires_at ? [[copy.expiryLabel, formatDate(link.expires_at)] as [string, string]] : []),
        ]}
      />

      {copy.warning && <WarningNotice>{copy.warning}</WarningNotice>}

      <ol className="steps">
        <li>
          <span className="steps__number" aria-hidden="true">
            1
          </span>
          <span>Create a passkey. Your device asks for your fingerprint, face or screen lock.</span>
        </li>
        <li>
          <span className="steps__number" aria-hidden="true">
            2
          </span>
          <span>Use the same passkey to sign in on this device from now on.</span>
        </li>
      </ol>

      <div className="stack stack--10">
        <button
          type="button"
          className="btn btn--primary btn--large btn--block"
          disabled={redeem.isPending || linkGone}
          aria-busy={redeem.isPending}
          onClick={() => redeem.mutate(link.token)}
        >
          {redeem.isPending ? "Waiting for your passkey…" : "Create passkey"}
        </button>
        <ErrorMessage>
          {redeem.isError &&
            (linkGone
              ? copy.invalid
              : describeError(redeem.error, {
                  invalid_token: "This page has been open too long. Open the link again.",
                }))}
        </ErrorMessage>
        <p className="small muted">
          The passkey stays on your device or in your password manager. macros stores only its public key.
        </p>
      </div>

      <div className="page-footer">{copy.footer}</div>
    </Layout>
  );
}
