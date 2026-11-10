import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { api } from "../api/client.ts";
import type { ExportFormat, Grant, Passkey } from "../api/contract.ts";
import { AppShell } from "../components/AppShell.tsx";
import { LockIcon } from "../components/icons.tsx";
import { ErrorMessage, IssuedLinkBox, Loading, SuccessMessage } from "../components/ui.tsx";
import { browser } from "../lib/browser.ts";
import { formatKcal, formatLongDay, formatNutrient, MACROS, NUTRIENT_LABEL } from "../lib/diary.ts";
import { describeError } from "../lib/errors.ts";
import { focusElement } from "../lib/focus.ts";
import { formatDate, timeAgo } from "../lib/format.ts";
import { canWrite, clientLabel } from "../lib/oauth.ts";
import { queries } from "../lib/queries.ts";
import { withStepUp } from "../lib/stepUp.ts";
import { usePageTitle } from "../lib/title.ts";

const STEP_UP_CANCELLED = "The passkey prompt closed, so nothing changed. Try again.";

type Feedback = { ok: string } | { error: string } | undefined;

const failed = (error: unknown): Feedback => ({
  error: describeError(error, { cancelled: STEP_UP_CANCELLED }),
});

function FeedbackMessage({ feedback }: { feedback: Feedback }) {
  if (!feedback) return null;
  return "ok" in feedback ? (
    <SuccessMessage>{feedback.ok}</SuccessMessage>
  ) : (
    <ErrorMessage>{feedback.error}</ErrorMessage>
  );
}

const passkeyName = (passkey: Passkey) =>
  passkey.name ?? (passkey.device_type === "multiDevice" ? "Synced passkey" : "Passkey on one device");

function passkeyLine(passkey: Passkey) {
  const added = `Added ${formatDate(passkey.created_at)}`;
  return passkey.last_used_at ? `${added} · used ${timeAgo(passkey.last_used_at)}` : added;
}

function PasskeysSection() {
  const queryClient = useQueryClient();
  const passkeys = useQuery(queries.passkeys);
  const heading = useRef<HTMLHeadingElement>(null);
  const [feedback, setFeedback] = useState<Feedback>();
  const clear = () => setFeedback(undefined);

  const remove = useMutation({
    mutationFn: (passkey: Passkey) =>
      withStepUp("passkey.remove", passkey.id, (stepUp) => api.removePasskey(passkey.id, stepUp)),
    onMutate: clear,
    onError: (error) => setFeedback(failed(error)),
    onSuccess: async (_, passkey) => {
      setFeedback({ ok: `Removed ${passkeyName(passkey)}.` });
      // The focused Remove button goes with the passkey.
      focusElement(heading.current);
      await queryClient.invalidateQueries({ queryKey: queries.passkeys.queryKey });
    },
  });
  // Adding a passkey on this device is a device link that this tab redeems at once.
  const add = useMutation({
    mutationFn: () => withStepUp("device_link.create", undefined, api.createDeviceLink),
    onMutate: clear,
    onError: (error) => setFeedback(failed(error)),
    onSuccess: (link) => browser.assign(link.url),
  });
  const deviceLink = useMutation({
    mutationFn: () => withStepUp("device_link.create", undefined, api.createDeviceLink),
    onMutate: clear,
    onError: (error) => setFeedback(failed(error)),
  });

  const list = passkeys.data?.passkeys ?? [];
  const linkBusy = add.isPending || add.isSuccess || deviceLink.isPending;

  return (
    <section aria-labelledby="passkeys-title" className="card">
      <h2 id="passkeys-title" className="card__title" ref={heading} tabIndex={-1}>
        Passkeys
      </h2>
      {passkeys.isPending && (
        <div className="card__empty">
          <Loading />
        </div>
      )}
      {passkeys.isError && (
        <div className="card__empty">
          <ErrorMessage>{describeError(passkeys.error)}</ErrorMessage>
        </div>
      )}
      <ul className="list">
        {list.map((passkey) => (
          <li key={passkey.id} className="passkey-row">
            <span className="passkey-row__text">
              <span>{passkeyName(passkey)}</span>
              <span className="small muted">{passkeyLine(passkey)}</span>
            </span>
            <button
              type="button"
              className="btn btn--danger-text"
              aria-label={`Remove ${passkeyName(passkey)}, added ${formatDate(passkey.created_at)}`}
              disabled={remove.isPending || list.length < 2}
              aria-busy={remove.isPending && remove.variables?.id === passkey.id}
              onClick={() => remove.mutate(passkey)}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      <div className="card__footer stack stack--12">
        {list.length === 1 && <p className="small muted">Add a second passkey before you remove this one.</p>}
        <div className="button-grid">
          <button
            type="button"
            className="btn btn--small"
            disabled={linkBusy}
            aria-busy={add.isPending}
            onClick={() => add.mutate()}
          >
            Add a passkey
          </button>
          <button
            type="button"
            className="btn btn--small"
            disabled={linkBusy}
            aria-busy={deviceLink.isPending}
            onClick={() => deviceLink.mutate()}
          >
            Link a device
          </button>
        </div>
        {deviceLink.data && (
          <>
            <p className="small">Open this link on the new device to create a passkey there.</p>
            <IssuedLinkBox
              label="Device link"
              url={deviceLink.data.url}
              expiresAt={deviceLink.data.expires_at}
            />
          </>
        )}
        <FeedbackMessage feedback={feedback} />
      </div>
    </section>
  );
}

function grantLine(grant: Grant) {
  const connected = `Connected ${formatDate(grant.created_at)}`;
  return grant.last_used_at ? `${connected} · last used ${timeAgo(grant.last_used_at)}` : connected;
}

function ConnectedAppsSection() {
  const queryClient = useQueryClient();
  const grants = useQuery(queries.grants);
  const heading = useRef<HTMLHeadingElement>(null);
  const [feedback, setFeedback] = useState<Feedback>();
  const revoke = useMutation({
    mutationFn: (grant: Grant) =>
      withStepUp("grant.revoke", grant.id, (stepUp) => api.revokeGrant(grant.id, stepUp)),
    onMutate: () => setFeedback(undefined),
    onError: (error) => setFeedback(failed(error)),
    onSuccess: async (_, grant) => {
      setFeedback({ ok: `Disconnected ${clientLabel(grant.client_id, grant.client_name)}.` });
      // The focused Disconnect button goes with the app.
      focusElement(heading.current);
      await queryClient.invalidateQueries({ queryKey: queries.grants.queryKey });
    },
  });
  const list = grants.data?.grants ?? [];

  return (
    <section aria-labelledby="apps-title" className="card">
      <h2 id="apps-title" className="card__title" ref={heading} tabIndex={-1}>
        Connected apps
      </h2>
      {grants.isPending && (
        <div className="card__empty">
          <Loading />
        </div>
      )}
      {grants.isError && (
        <div className="card__empty">
          <ErrorMessage>{describeError(grants.error)}</ErrorMessage>
        </div>
      )}
      {grants.isSuccess && list.length === 0 && (
        <p className="card__empty">No apps are connected. Connect one from Claude or ChatGPT.</p>
      )}
      <ul className="list">
        {list.map((grant) => {
          const name = clientLabel(grant.client_id, grant.client_name);
          return (
            <li key={grant.id} className="app-row">
              <div className="app-row__head">
                <span className="app-row__name">{name}</span>
                {canWrite(grant.scopes) ? (
                  <span className="pill pill--primary">Read and write</span>
                ) : (
                  <span className="pill pill--neutral">Read only</span>
                )}
              </div>
              <span className="small muted">{grantLine(grant)}</span>
              <button
                type="button"
                className="btn btn--danger-outline"
                aria-label={`Disconnect ${name}, connected ${formatDate(grant.created_at)}`}
                disabled={revoke.isPending}
                aria-busy={revoke.isPending && revoke.variables?.id === grant.id}
                onClick={() => revoke.mutate(grant)}
              >
                Disconnect
              </button>
            </li>
          );
        })}
      </ul>
      {feedback && (
        <div className="card__footer">
          <FeedbackMessage feedback={feedback} />
        </div>
      )}
    </section>
  );
}

function GoalsSection() {
  const goals = useQuery(queries.goals);
  const current = goals.data?.current;
  return (
    <section aria-labelledby="goals-title" className="card card--padded card--row">
      <span className="card__text">
        <h2 id="goals-title">Daily goals</h2>
        <span className="small muted">
          {goals.isPending
            ? "Loading…"
            : goals.isError
              ? describeError(goals.error)
              : current
                ? `${formatKcal(current.energy_kcal ?? 0)} kcal${MACROS.map((key) =>
                    current[key] === null
                      ? ""
                      : ` · ${NUTRIENT_LABEL[key].charAt(0)} ${formatNutrient(key, current[key] as number)} g`,
                  ).join("")}, from ${formatLongDay(current.effective_from)}`
                : "No goal yet."}
        </span>
      </span>
      <Link to="/goals" className="text-14 link-target">
        {current ? "Change" : "Set a goal"}
        <span className="visually-hidden"> daily goals</span>
      </Link>
    </section>
  );
}

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function ExportSection() {
  const exportData = useMutation({
    mutationFn: (format: ExportFormat) =>
      withStepUp("export", undefined, (stepUp) => api.exportData(format, stepUp)),
    onSuccess: ({ blob, filename }, format) =>
      download(blob, filename ?? `macros-export-${new Date().toISOString().slice(0, 10)}.${format}`),
  });
  return (
    <section aria-labelledby="export-title" className="card card--padded">
      <h2 id="export-title">Export your data</h2>
      <p className="muted text-14">Diary, custom foods and goals. The file downloads to this device.</p>
      <div className="button-grid">
        {(["json", "csv"] as const).map((format) => (
          <button
            key={format}
            type="button"
            className="btn btn--small"
            disabled={exportData.isPending}
            aria-busy={exportData.isPending && exportData.variables === format}
            onClick={() => exportData.mutate(format)}
          >
            Export {format.toUpperCase()}
          </button>
        ))}
      </div>
      {exportData.isSuccess && <SuccessMessage>Export downloaded.</SuccessMessage>}
      <ErrorMessage>
        {exportData.isError && describeError(exportData.error, { cancelled: STEP_UP_CANCELLED })}
      </ErrorMessage>
    </section>
  );
}

function DataSourcesSection() {
  return (
    <section aria-labelledby="sources-title" className="card card--padded">
      <h2 id="sources-title">Data sources</h2>
      <p className="muted text-14">
        Generic foods marked CoFID come from the UK Composition of Foods Integrated Dataset (CoFID) Labelling
        dataset 2021, Quadram Institute Bioscience, under the{" "}
        <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/" target="_blank" rel="noreferrer">
          CC BY-NC-SA 4.0 licence
        </a>
        . macros changed the data: starch is left out, missing kcal or kJ values are derived, trace values
        count as 0, whitespace in names is tidied, and values are rounded for display.
      </p>
      <p className="muted text-14">
        Packaged foods marked Open Food Facts come from{" "}
        <a href="https://world.openfoodfacts.org" target="_blank" rel="noreferrer">
          Open Food Facts
        </a>
        , under the{" "}
        <a href="https://opendatacommons.org/licenses/odbl/1-0/" target="_blank" rel="noreferrer">
          Open Database License
        </a>
        .
      </p>
    </section>
  );
}

export function AccountPage() {
  usePageTitle("Account");
  const account = useQuery(queries.account);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const signOut = useMutation({
    mutationFn: api.signOut,
    onSuccess: async () => {
      queryClient.clear();
      await navigate({ to: "/sign-in" });
    },
  });

  return (
    <AppShell>
      <header className="app-header">
        <div className="app-header__inner">
          <h1>Account</h1>
          {account.data && (
            <span className="muted text-14">
              {account.data.display_name} · Time zone {account.data.time_zone}
            </span>
          )}
        </div>
      </header>
      <main className="app-main">
        <p className="message muted small">
          <LockIcon size={16} />
          <span>Changes on this page ask you to confirm with your passkey first.</span>
        </p>
        <PasskeysSection />
        <ConnectedAppsSection />
        <GoalsSection />
        <ExportSection />
        <DataSourcesSection />
        <button
          type="button"
          className="btn btn--medium btn--transparent"
          disabled={signOut.isPending}
          onClick={() => signOut.mutate()}
        >
          Sign out
        </button>
        <ErrorMessage>{signOut.isError && describeError(signOut.error)}</ErrorMessage>
      </main>
    </AppShell>
  );
}
