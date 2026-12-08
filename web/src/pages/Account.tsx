import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { api } from "../api/client.ts";
import type { AppToken, ExportFormat, Grant, Passkey } from "../api/contract.ts";
import { AppShell } from "../components/AppShell.tsx";
import { CirclePlusIcon, DownloadIcon, PhoneIcon } from "../components/icons.tsx";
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
    <section aria-labelledby="passkeys-title" className="section">
      <div className="section__head">
        <h2 id="passkeys-title" className="section-title" ref={heading} tabIndex={-1}>
          Passkeys
        </h2>
      </div>
      {passkeys.isPending && <Loading />}
      {passkeys.isError && <ErrorMessage>{describeError(passkeys.error)}</ErrorMessage>}
      <ul className="group">
        {list.map((passkey) => (
          <li key={passkey.id} className="group-row">
            <span className="group-row__text">
              <span>{passkeyName(passkey)}</span>
              <span className="group-row__sub">{passkeyLine(passkey)}</span>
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
        <li>
          <button
            type="button"
            className="group-row group-row--action"
            disabled={linkBusy}
            aria-busy={add.isPending}
            onClick={() => add.mutate()}
          >
            <CirclePlusIcon size={22} />
            Add a passkey
          </button>
        </li>
        <li>
          <button
            type="button"
            className="group-row group-row--action"
            disabled={linkBusy}
            aria-busy={deviceLink.isPending}
            onClick={() => deviceLink.mutate()}
          >
            <PhoneIcon size={22} />
            Link a device
          </button>
        </li>
      </ul>
      {list.length === 1 && <p className="group-note">Add a second passkey before you remove this one.</p>}
      <p className="group-note">Changes on this page ask you to confirm with your passkey first.</p>
      {deviceLink.data && (
        <div className="group group--padded">
          <p className="small">Open this link on the new device to create a passkey there.</p>
          <IssuedLinkBox
            label="Device link"
            url={deviceLink.data.url}
            expiresAt={deviceLink.data.expires_at}
          />
        </div>
      )}
      <div className="section__feedback">
        <FeedbackMessage feedback={feedback} />
      </div>
    </section>
  );
}

function grantLine(grant: Grant) {
  const connected = `Connected ${formatDate(grant.created_at)}`;
  return grant.last_used_at ? `${connected} · last used ${timeAgo(grant.last_used_at)}` : connected;
}

function appTokenLine(token: AppToken) {
  const linked = `${token.device_name} · Linked ${formatDate(token.created_at)}`;
  return token.last_used_at ? `${linked} · last used ${timeAgo(token.last_used_at)}` : linked;
}

function ConnectedAppsSection() {
  const queryClient = useQueryClient();
  const grants = useQuery(queries.grants);
  const appTokens = useQuery(queries.appTokens);
  const heading = useRef<HTMLHeadingElement>(null);
  const [feedback, setFeedback] = useState<Feedback>();
  const disconnected = async (message: string) => {
    setFeedback({ ok: message });
    // The focused Disconnect button goes with the app.
    focusElement(heading.current);
    await queryClient.invalidateQueries({ queryKey: queries.grants.queryKey });
    await queryClient.invalidateQueries({ queryKey: queries.appTokens.queryKey });
  };
  const revoke = useMutation({
    mutationFn: (grant: Grant) =>
      withStepUp("grant.revoke", grant.id, (stepUp) => api.revokeGrant(grant.id, stepUp)),
    onMutate: () => setFeedback(undefined),
    onError: (error) => setFeedback(failed(error)),
    onSuccess: (_, grant) => disconnected(`Disconnected ${clientLabel(grant.client_id, grant.client_name)}.`),
  });
  const revokeApp = useMutation({
    mutationFn: (token: AppToken) =>
      withStepUp("app_token.revoke", token.id, (stepUp) => api.revokeAppToken(token.id, stepUp)),
    onMutate: () => setFeedback(undefined),
    onError: (error) => setFeedback(failed(error)),
    onSuccess: (_, token) => disconnected(`Disconnected the iPhone app on ${token.device_name}.`),
  });
  const busy = revoke.isPending || revokeApp.isPending;
  const list = grants.data?.grants ?? [];
  const phones = appTokens.data?.app_tokens ?? [];

  return (
    <section aria-labelledby="apps-title" className="section">
      <div className="section__head">
        <h2 id="apps-title" className="section-title" ref={heading} tabIndex={-1}>
          Connected apps
        </h2>
      </div>
      {(grants.isPending || appTokens.isPending) && <Loading />}
      {grants.isError && <ErrorMessage>{describeError(grants.error)}</ErrorMessage>}
      {appTokens.isError && <ErrorMessage>{describeError(appTokens.error)}</ErrorMessage>}
      {grants.isSuccess && appTokens.isSuccess && list.length === 0 && phones.length === 0 && (
        <p className="group group--padded muted">
          No apps are connected. Connect one from Claude or ChatGPT.
        </p>
      )}
      {list.length + phones.length > 0 && (
        <ul className="group">
          {phones.map((token) => (
            <li key={token.id} className="group-row">
              <span className="group-row__text">
                <span>iPhone app</span>
                <span className="group-row__sub">{appTokenLine(token)}</span>
              </span>
              <button
                type="button"
                className="btn btn--danger-text"
                aria-label={`Disconnect the iPhone app on ${token.device_name}, linked ${formatDate(token.created_at)}`}
                disabled={busy}
                aria-busy={revokeApp.isPending && revokeApp.variables?.id === token.id}
                onClick={() => revokeApp.mutate(token)}
              >
                Disconnect
              </button>
            </li>
          ))}
          {list.map((grant) => {
            const name = clientLabel(grant.client_id, grant.client_name);
            return (
              <li key={grant.id} className="group-row">
                <span className="group-row__text">
                  <span>{name}</span>
                  <span className="group-row__sub">
                    {canWrite(grant.scopes) ? "Read and write" : "Read only"} · {grantLine(grant)}
                  </span>
                </span>
                <button
                  type="button"
                  className="btn btn--danger-text"
                  aria-label={`Disconnect ${name}, connected ${formatDate(grant.created_at)}`}
                  disabled={busy}
                  aria-busy={revoke.isPending && revoke.variables?.id === grant.id}
                  onClick={() => revoke.mutate(grant)}
                >
                  Disconnect
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="section__feedback">
        <FeedbackMessage feedback={feedback} />
      </div>
    </section>
  );
}

const MACRO_SWATCH = { protein_g: "protein", carbohydrate_g: "carbs", fat_g: "fat" } as const;

function GoalsSection() {
  const goals = useQuery(queries.goals);
  const current = goals.data?.current;
  return (
    <section aria-labelledby="goals-title" className="section">
      <div className="section__head">
        <h2 id="goals-title" className="section-title">
          Daily goals
        </h2>
        <Link to="/goals" className="section__link">
          {current ? "Change" : "Set a goal"}
          <span className="visually-hidden"> daily goals</span>
        </Link>
      </div>
      {goals.isPending && <Loading />}
      {goals.isError && <ErrorMessage>{describeError(goals.error)}</ErrorMessage>}
      {goals.isSuccess &&
        (current ? (
          <>
            <dl className="group">
              <div className="group-row">
                <dt className="group-row__text">Energy</dt>
                <dd className="group-row__value figure">
                  {formatKcal(current.energy_kcal ?? 0)} <span className="unit">kcal</span>
                </dd>
              </div>
              {MACROS.map((key) => (
                <div key={key} className="group-row">
                  <dt className="group-row__text goal-row__name">
                    <span className={`swatch swatch--${MACRO_SWATCH[key]}`} aria-hidden="true" />
                    {NUTRIENT_LABEL[key]}
                  </dt>
                  <dd className="group-row__value figure">
                    {current[key] === null ? (
                      <span className="unit">no goal</span>
                    ) : (
                      <>
                        {formatNutrient(key, current[key] as number)} <span className="unit">g</span>
                      </>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="group-note">In use from {formatLongDay(current.effective_from)}.</p>
          </>
        ) : (
          <p className="group group--padded muted">No goal yet.</p>
        ))}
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
    <section aria-labelledby="export-title" className="section">
      <div className="section__head">
        <h2 id="export-title" className="section-title">
          Export your data
        </h2>
      </div>
      <div className="group">
        {(["json", "csv"] as const).map((format) => (
          <button
            key={format}
            type="button"
            className="group-row group-row--action"
            disabled={exportData.isPending}
            aria-busy={exportData.isPending && exportData.variables === format}
            onClick={() => exportData.mutate(format)}
          >
            <span className="group-row__text">Export {format.toUpperCase()}</span>
            <DownloadIcon size={20} />
          </button>
        ))}
      </div>
      <p className="group-note">Diary, custom foods and goals. The file downloads to this device.</p>
      <div className="section__feedback">
        {exportData.isSuccess && <SuccessMessage>Export downloaded.</SuccessMessage>}
        <ErrorMessage>
          {exportData.isError && describeError(exportData.error, { cancelled: STEP_UP_CANCELLED })}
        </ErrorMessage>
      </div>
    </section>
  );
}

function DataSourcesSection() {
  return (
    <section aria-labelledby="sources-title" className="section">
      <div className="section__head">
        <h2 id="sources-title" className="section-title">
          Data sources
        </h2>
      </div>
      <div className="group group--padded data-sources">
        <p>
          Generic foods marked CoFID come from the UK Composition of Foods Integrated Dataset (CoFID)
          Labelling dataset 2021, Quadram Institute Bioscience, under the{" "}
          <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/" target="_blank" rel="noreferrer">
            CC BY-NC-SA 4.0 licence
          </a>
          . macros changed the data: starch is left out, missing kcal or kJ values are derived, trace values
          count as 0, whitespace in names is tidied, and values are rounded for display.
        </p>
        <p>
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
      </div>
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
            <span>
              {account.data.display_name} · Time zone {account.data.time_zone}
            </span>
          )}
        </div>
      </header>
      <main className="app-main">
        <GoalsSection />
        <ConnectedAppsSection />
        <PasskeysSection />
        <ExportSection />
        <DataSourcesSection />
        <button
          type="button"
          className="btn btn--large btn--block account-sign-out"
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
