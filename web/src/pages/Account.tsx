import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../api/client.ts";
import type { ConnectedApp, ExportFormat, Passkey } from "../api/contract.ts";
import { LockIcon } from "../components/icons.tsx";
import { ErrorMessage, IssuedLinkBox, Loading, SuccessMessage } from "../components/ui.tsx";
import { describeError } from "../lib/errors.ts";
import { formatDate, timeAgo } from "../lib/format.ts";
import { canWrite, clientLabel } from "../lib/oauth.ts";
import { queries } from "../lib/queries.ts";
import { stepUp } from "../lib/stepUp.ts";
import { usePageTitle } from "../lib/title.ts";
import { createCredential } from "../lib/webauthn.ts";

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

function passkeyLine(passkey: Passkey) {
  const added = `Added ${formatDate(passkey.createdAt)}`;
  return passkey.lastUsedAt ? `${added} · used ${timeAgo(passkey.lastUsedAt)}` : `${added} · not used yet`;
}

function PasskeysSection() {
  const queryClient = useQueryClient();
  const passkeys = useQuery(queries.passkeys);
  const [feedback, setFeedback] = useState<Feedback>();
  const refresh = () => queryClient.invalidateQueries({ queryKey: queries.passkeys.queryKey });
  const clear = () => setFeedback(undefined);

  const remove = useMutation({
    mutationFn: async (passkey: Passkey) =>
      api.removePasskey(passkey.id, await stepUp("passkey.remove", passkey.id)),
    onMutate: clear,
    onError: (error) => setFeedback(failed(error)),
    onSuccess: async (_, passkey) => {
      setFeedback({ ok: `Removed ${passkey.name ?? "the passkey"}.` });
      await refresh();
    },
  });
  const add = useMutation({
    mutationFn: async () => {
      const { token, options } = await api.addPasskeyOptions(await stepUp("passkey.add"));
      return api.addPasskeyVerify(token, await createCredential(options));
    },
    onMutate: clear,
    onError: (error) => setFeedback(failed(error)),
    onSuccess: async () => {
      setFeedback({ ok: "Passkey added." });
      await refresh();
    },
  });
  const deviceLink = useMutation({
    mutationFn: async () => api.createDeviceLink(await stepUp("device_link.create")),
    onMutate: clear,
    onError: (error) => setFeedback(failed(error)),
  });

  const list = passkeys.data?.passkeys ?? [];

  return (
    <section aria-labelledby="passkeys-title" className="card">
      <h2 id="passkeys-title" className="card__title">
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
              <span>{passkey.name ?? "Passkey"}</span>
              <span className="small muted">{passkeyLine(passkey)}</span>
            </span>
            <button
              type="button"
              className="btn btn--danger-text"
              aria-label={`Remove ${passkey.name ?? "passkey"}, added ${formatDate(passkey.createdAt)}`}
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
            disabled={add.isPending}
            aria-busy={add.isPending}
            onClick={() => add.mutate()}
          >
            Add a passkey
          </button>
          <button
            type="button"
            className="btn btn--small"
            disabled={deviceLink.isPending}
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
              expiresAt={deviceLink.data.expiresAt}
            />
          </>
        )}
        <FeedbackMessage feedback={feedback} />
      </div>
    </section>
  );
}

function appLine(app: ConnectedApp) {
  const connected = `Connected ${formatDate(app.connectedAt)}`;
  return app.lastUsedAt
    ? `${connected} · last used ${timeAgo(app.lastUsedAt)}`
    : `${connected} · not used yet`;
}

function ConnectedAppsSection() {
  const queryClient = useQueryClient();
  const apps = useQuery(queries.connectedApps);
  const [feedback, setFeedback] = useState<Feedback>();
  const revoke = useMutation({
    mutationFn: async (app: ConnectedApp) =>
      api.revokeApp(app.grantId, await stepUp("grant.revoke", app.grantId)),
    onMutate: () => setFeedback(undefined),
    onError: (error) => setFeedback(failed(error)),
    onSuccess: async (_, app) => {
      setFeedback({ ok: `Disconnected ${clientLabel(app.clientId, app.name)}.` });
      await queryClient.invalidateQueries({ queryKey: queries.connectedApps.queryKey });
    },
  });
  const list = apps.data?.apps ?? [];

  return (
    <section aria-labelledby="apps-title" className="card">
      <h2 id="apps-title" className="card__title">
        Connected apps
      </h2>
      {apps.isPending && (
        <div className="card__empty">
          <Loading />
        </div>
      )}
      {apps.isError && (
        <div className="card__empty">
          <ErrorMessage>{describeError(apps.error)}</ErrorMessage>
        </div>
      )}
      {apps.isSuccess && list.length === 0 && (
        <p className="card__empty">No apps are connected. Connect one from Claude or ChatGPT.</p>
      )}
      <ul className="list">
        {list.map((app) => {
          const name = clientLabel(app.clientId, app.name);
          return (
            <li key={app.grantId} className="app-row">
              <div className="app-row__head">
                <span className="app-row__name">{name}</span>
                {canWrite(app.scopes) ? (
                  <span className="pill pill--primary">Read and write</span>
                ) : (
                  <span className="pill pill--neutral">Read only</span>
                )}
              </div>
              <span className="small muted">{appLine(app)}</span>
              <button
                type="button"
                className="btn btn--danger-outline"
                aria-label={`Disconnect ${name}, connected ${formatDate(app.connectedAt)}`}
                disabled={revoke.isPending}
                aria-busy={revoke.isPending && revoke.variables?.grantId === app.grantId}
                onClick={() => revoke.mutate(app)}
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
    mutationFn: async (format: ExportFormat) => api.exportData(format, await stepUp("export")),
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

export function AccountPage() {
  usePageTitle("Account");
  const me = useQuery(queries.me);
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
    <div>
      <header className="app-header">
        <div className="app-header__inner">
          <h1>Account</h1>
          {me.data && (
            <span className="muted text-14">
              {me.data.name} · Time zone {me.data.timeZone}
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
        <ExportSection />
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
    </div>
  );
}
