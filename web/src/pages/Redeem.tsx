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

// Invite, device link, and recovery redemption share the invite design. Device and recovery links
// have no design of their own; they reuse this layout with their own copy.
interface Copy {
  pageTitle: string;
  title: string;
  lead: (link: LinkStartResponse) => ReactNode;
  nameLabel: string;
  expiryLabel: string;
  warning?: string;
  footer: string;
  invalid: string;
}

const COPY: Record<LinkKind, Copy> = {
  invite: {
    pageTitle: "Join macros",
    title: "Join the household diary",
    lead: (link) =>
      `${link.issuerName ?? "Your household admin"} invited you. Your diary is private: other household members cannot see it.`,
    nameLabel: "Name",
    expiryLabel: "Invite expires",
    footer: "This invite works once. If it has expired, ask the admin for a new one.",
    invalid: "This invite has expired or was already used. Ask the admin for a new one.",
  },
  device: {
    pageTitle: "Add this device",
    title: "Add this device",
    lead: (link) => `Create a passkey on this device for ${link.name}. You then sign in here with it.`,
    nameLabel: "Account",
    expiryLabel: "Link expires",
    footer: "This link works once. If it has expired, create a new one from Account on your other device.",
    invalid: "This link has expired or was already used. Create a new one from Account on your other device.",
  },
  recovery: {
    pageTitle: "Reset your access",
    title: "Reset your access",
    lead: (link) => `${link.issuerName ?? "Your household admin"} created this recovery link for you.`,
    nameLabel: "Account",
    expiryLabel: "Link expires",
    warning:
      "Your new passkey replaces all your old passkeys. macros signs you out everywhere and disconnects your apps. Your diary stays.",
    footer: "This link works once. If it has expired, ask the admin for a new one.",
    invalid: "This recovery link has expired or was already used. Ask the admin for a new one.",
  },
};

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

export function RedeemPage({ kind }: { kind: LinkKind }) {
  const copy = COPY[kind];
  usePageTitle(copy.pageTitle);
  const code = useFragmentCode();

  const start = useQuery({
    queryKey: ["link", kind, code],
    queryFn: () => api.startLink(kind, code ?? ""),
    enabled: !!code,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });

  const redeem = useMutation({
    mutationFn: async (token: string) => {
      const { token: challengeToken, options } = await api.linkOptions(token);
      const response = await createCredential(options);
      await api.verifyLink(challengeToken, response);
    },
  });

  if (!code) {
    return (
      <Layout>
        <div className="stack">
          <h1>{copy.title}</h1>
          <ErrorMessage>
            This link is incomplete. Open the full link again, or ask for a new one.
          </ErrorMessage>
        </div>
      </Layout>
    );
  }

  if (start.isError) {
    const expired = isApiError(start.error, 404) || isApiError(start.error, 409);
    return (
      <Layout>
        <div className="stack">
          <h1>{copy.title}</h1>
          <ErrorMessage>{expired ? copy.invalid : describeError(start.error)}</ErrorMessage>
        </div>
      </Layout>
    );
  }

  if (!start.data) {
    return (
      <Layout>
        <Loading label="Checking the link" />
      </Layout>
    );
  }

  const link = start.data;

  if (redeem.isSuccess) {
    return (
      <Layout>
        <div className="stack">
          <h1>Passkey created</h1>
          <SuccessMessage>Your passkey is ready. Sign in with it now.</SuccessMessage>
        </div>
        <Link to="/sign-in" className="btn btn--primary btn--large btn--block">
          Sign in
        </Link>
      </Layout>
    );
  }

  const linkGone = isApiError(redeem.error, 409) && redeem.error.code === "invalid_link";

  return (
    <Layout>
      <div className="stack">
        <h1>{copy.title}</h1>
        <p className="lead">{copy.lead(link)}</p>
      </div>

      <Details
        rows={[
          [copy.nameLabel, link.name],
          [copy.expiryLabel, formatDate(link.expiresAt)],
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
