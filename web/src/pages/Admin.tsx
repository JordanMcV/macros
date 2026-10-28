import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "../api/client.ts";
import type { AdminUser, AuditEvent, InviteStatus } from "../api/contract.ts";
import { isApiError } from "../api/http.ts";
import { LogoMark, MoreIcon, PlusIcon } from "../components/icons.tsx";
import { ErrorMessage, IssuedLinkBox, Loading } from "../components/ui.tsx";
import { describeEvent } from "../lib/audit.ts";
import { describeError } from "../lib/errors.ts";
import { useOnChange } from "../lib/focus.ts";
import { formatDate, formatShortDateTime } from "../lib/format.ts";
import { queries } from "../lib/queries.ts";
import { usePageTitle } from "../lib/title.ts";

// The admin API exists only on the tailnet listener (SDD 8.3), and only for the admin role. On the
// public listener every admin path answers 404, so a page that cannot load its list says why.
function adminLoadError(error: unknown) {
  if (isApiError(error, 404)) return "Admin pages work only on the tailnet address, port 8443.";
  return adminActionError(error);
}

function adminActionError(error: unknown) {
  if (isApiError(error, 403)) return "Your account is not an admin.";
  return describeError(error, {
    cannot_disable_self: "You cannot disable your own account.",
    invalid_request: "Check the form and try again.",
  });
}

export function AdminLayout({ children }: { children: ReactNode }) {
  return (
    <div className="admin">
      <header className="app-header">
        <div className="admin-header__inner">
          <div className="admin-brand">
            <LogoMark size={28} />
            <span>macros admin</span>
            <span className="pill pill--neutral">Tailnet only</span>
          </div>
          <nav aria-label="Admin sections" className="admin-nav">
            <Link to="/admin" activeOptions={{ exact: true }}>
              Users
            </Link>
            <Link to="/admin/invites">Invites</Link>
            <Link to="/admin/audit">Audit log</Link>
            <Link to="/account">Your account</Link>
          </nav>
        </div>
      </header>
      <main className="admin-main">{children}</main>
    </div>
  );
}

// A value the server does not report yet (contract.ts marks it missing).
function Unknown() {
  return (
    <span className="muted">
      <span aria-hidden="true">–</span>
      <span className="visually-hidden">Not known</span>
    </span>
  );
}

function status(user: AdminUser) {
  if (user.disabled_at) return { label: "Disabled", dot: "status__dot status__dot--off" };
  if (user.recovery_pending) return { label: "Recovery link sent", dot: "status__dot status__dot--pending" };
  return { label: "Active", dot: "status__dot" };
}

function StatusLabel({ user }: { user: AdminUser }) {
  const { label, dot } = status(user);
  return (
    <span className="status">
      <span className={dot} aria-hidden="true" />
      {label}
    </span>
  );
}

// Audit events carry user ids. The users list supplies the names.
function useUserNames() {
  const users = useQuery(queries.adminUsers);
  return useMemo(
    () => new Map((users.data?.users ?? []).map((user) => [user.user_id, user.display_name])),
    [users.data],
  );
}

function ActivityList({ events }: { events: AuditEvent[] }) {
  const names = useUserNames();
  return (
    <ul className="activity">
      {events.map((event) => (
        <li key={event.id}>
          <time dateTime={event.at}>{formatShortDateTime(event.at)}</time>
          <span>{describeEvent(event, names)}</span>
        </li>
      ))}
    </ul>
  );
}

interface RowActionsProps {
  user: AdminUser;
  isSelf: boolean;
  buttonRef: (element: HTMLButtonElement | null) => void;
  onReset: (user: AdminUser) => void;
  onToggleDisabled: (user: AdminUser) => void;
}

function RowActions({ user, isSelf, buttonRef, onReset, onToggleDisabled }: RowActionsProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const ref = useRef<HTMLTableCellElement>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
        setOpen(false);
        button.current?.focus();
      } else if (!ref.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  // The menu item goes away with the menu, so focus returns to the menu button first. Reset access
  // then moves it on to its panel.
  const choose = (action: (user: AdminUser) => void) => () => {
    setOpen(false);
    button.current?.focus();
    action(user);
  };
  return (
    <td className="actions" ref={ref}>
      <button
        type="button"
        className="btn btn--ghost btn--icon"
        aria-label={`Actions for ${user.display_name}`}
        aria-expanded={open}
        aria-controls={menuId}
        ref={(element) => {
          button.current = element;
          buttonRef(element);
        }}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreIcon />
      </button>
      {open && (
        <div className="row-menu" id={menuId}>
          <button type="button" onClick={choose(onReset)}>
            Reset access
          </button>
          {!isSelf && (
            <button type="button" onClick={choose(onToggleDisabled)}>
              {user.disabled_at ? "Enable" : "Disable"}
            </button>
          )}
        </div>
      )}
    </td>
  );
}

function CreateInvite() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const toggle = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const create = useMutation({
    mutationFn: (inviteeName: string) => api.createInvite(inviteeName),
    onSuccess: () => {
      setName("");
      return queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
  });
  // Each opening starts clean: an invite link is shown once, right after it is created.
  const show = (value: boolean) => {
    create.reset();
    setName("");
    setOpen(value);
  };
  useOnChange(`${open}:${create.isSuccess}`, () => {
    if (!open) toggle.current?.focus();
    else if (create.isSuccess) heading.current?.focus();
    else input.current?.focus();
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) create.mutate(name.trim());
  };

  if (!open) {
    return (
      <button type="button" className="btn btn--primary" ref={toggle} onClick={() => show(true)}>
        <PlusIcon size={18} />
        Create invite
      </button>
    );
  }
  return (
    <section aria-labelledby="invite-title" className="panel">
      <h2 id="invite-title" ref={heading} tabIndex={-1}>
        Create an invite
      </h2>
      {create.data ? (
        <IssuedLinkBox label="Invite link" url={create.data.url} expiresAt={create.data.expires_at} />
      ) : (
        <form className="stack stack--12" onSubmit={submit}>
          <div className="field">
            <label htmlFor="invitee-name">Name *</label>
            <input
              id="invitee-name"
              ref={input}
              className="input"
              value={name}
              required
              maxLength={100}
              autoComplete="off"
              onChange={(event) => setName(event.target.value)}
            />
            <span className="small muted">
              The new user sees this name. The invite works once, for 7 days.
            </span>
          </div>
          <div className="button-row">
            <button
              type="submit"
              className="btn btn--primary"
              disabled={create.isPending}
              aria-busy={create.isPending}
            >
              Create invite
            </button>
            <button type="button" className="btn" onClick={() => show(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <ErrorMessage>{create.isError && adminActionError(create.error)}</ErrorMessage>
      {create.data && (
        <div className="button-row">
          <button type="button" className="btn" onClick={() => create.reset()}>
            Create another
          </button>
          <button type="button" className="btn" onClick={() => show(false)}>
            Done
          </button>
        </div>
      )}
    </section>
  );
}

// The server asks for 3 to 500 characters.
const MIN_REASON = 3;

function ResetAccess({ user, onClose }: { user: AdminUser; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");
  const [touched, setTouched] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const reset = useMutation({
    mutationFn: () => api.createRecoveryLink(user.user_id, reason.trim()),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["admin"] }),
  });
  useEffect(() => heading.current?.focus(), []);
  // The form, and the button that had focus, give way to the link.
  useOnChange(String(reset.isSuccess), () => heading.current?.focus());
  const valid = reason.trim().length >= MIN_REASON;
  const missing = touched && !valid;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (valid) reset.mutate();
  };

  return (
    <section aria-labelledby="recovery-title" className="panel">
      <h2 id="recovery-title" ref={heading} tabIndex={-1}>
        Reset access for {user.display_name}
      </h2>
      <p className="muted text-14">
        A recovery link removes all of this user's passkeys, signs them out everywhere and disconnects their
        apps. Their diary stays.
      </p>
      {reset.data ? (
        <>
          <p className="text-14">Send the link to {user.display_name} directly.</p>
          <IssuedLinkBox label="Recovery link" url={reset.data.url} expiresAt={reset.data.expires_at} />
          <div className="button-row">
            <button type="button" className="btn" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      ) : (
        <form className="stack stack--12" onSubmit={submit} noValidate>
          <div className="field">
            <label htmlFor="reason">Reason *</label>
            <input
              id="reason"
              className="input"
              value={reason}
              maxLength={500}
              autoComplete="off"
              aria-invalid={missing}
              aria-describedby="reason-hint"
              onChange={(event) => setReason(event.target.value)}
            />
            <span id="reason-hint" className="small muted">
              The audit log keeps this reason.
            </span>
            {missing && <ErrorMessage>Enter a reason of at least {MIN_REASON} characters.</ErrorMessage>}
          </div>
          <div className="button-row">
            <button
              type="submit"
              className="btn btn--danger"
              disabled={reset.isPending}
              aria-busy={reset.isPending}
            >
              Reset access
            </button>
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
          </div>
          <ErrorMessage>{reset.isError && adminActionError(reset.error)}</ErrorMessage>
        </form>
      )}
    </section>
  );
}

function RecentActivity() {
  const activity = useQuery(queries.recentActivity);
  // Step-up confirmations come with other events, so they would crowd out the summary.
  const events = (activity.data?.events ?? [])
    .filter((event) => event.kind !== "account.step_up")
    .slice(0, 6);
  return (
    <section aria-labelledby="audit-title" className="panel">
      <div className="panel__head">
        <h2 id="audit-title">Recent activity</h2>
        <Link to="/admin/audit" className="text-14 link-target">
          Open audit log
        </Link>
      </div>
      {activity.isPending && <Loading />}
      <ErrorMessage>{activity.isError && adminLoadError(activity.error)}</ErrorMessage>
      {activity.data && events.length === 0 && <p className="muted text-14">No activity yet.</p>}
      <ActivityList events={events} />
    </section>
  );
}

function LastSignIn({ user }: { user: AdminUser }) {
  if (user.last_sign_in_at === undefined) return <Unknown />;
  return user.last_sign_in_at ? formatDate(user.last_sign_in_at) : <span className="muted">Never</span>;
}

export function AdminUsersPage() {
  usePageTitle("Users");
  const queryClient = useQueryClient();
  const users = useQuery(queries.adminUsers);
  // The route guard loaded the session, so the admin's own id is known before the table renders.
  const selfId = useQuery(queries.session).data?.user.id;
  const [resetUser, setResetUser] = useState<AdminUser>();
  const actionButtons = useRef(new Map<string, HTMLButtonElement>());
  const closeReset = () => {
    const id = resetUser?.user_id;
    setResetUser(undefined);
    if (id) actionButtons.current.get(id)?.focus();
  };
  const toggle = useMutation({
    mutationFn: async (user: AdminUser) => {
      if (user.disabled_at) await api.enableUser(user.user_id);
      else await api.disableUser(user.user_id);
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["admin"] }),
  });

  const list = users.data?.users ?? [];

  return (
    <AdminLayout>
      <div className="admin-title">
        <div className="stack">
          <h1>Users</h1>
          {users.data && (
            <span className="muted text-14">
              {list.length} {list.length === 1 ? "user" : "users"}. Each diary is private to its user.
            </span>
          )}
        </div>
        <CreateInvite />
      </div>

      {users.isPending && <Loading />}
      <ErrorMessage>{users.isError && adminLoadError(users.error)}</ErrorMessage>
      <ErrorMessage>{toggle.isError && adminActionError(toggle.error)}</ErrorMessage>
      {users.data && (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users scroll the table at phone width.
        <section className="table-wrap" aria-label="Users table" tabIndex={0}>
          <table className="table">
            <caption className="visually-hidden">Users</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Role</th>
                <th scope="col" className="num">
                  Passkeys
                </th>
                <th scope="col" className="num">
                  Connected apps
                </th>
                <th scope="col">Last sign-in</th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.map((user) => (
                <tr key={user.user_id}>
                  <th scope="row">{user.display_name}</th>
                  <td>{user.role === "admin" ? "Admin" : "Member"}</td>
                  <td className="num">{user.passkeys}</td>
                  <td className="num">{user.connected_apps ?? <Unknown />}</td>
                  <td>
                    <LastSignIn user={user} />
                  </td>
                  <td>
                    <StatusLabel user={user} />
                  </td>
                  <RowActions
                    user={user}
                    isSelf={!selfId || user.user_id === selfId}
                    buttonRef={(element) => {
                      if (element) actionButtons.current.set(user.user_id, element);
                      else actionButtons.current.delete(user.user_id);
                    }}
                    onReset={setResetUser}
                    onToggleDisabled={(target) => toggle.mutate(target)}
                  />
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <div className="panels">
        {resetUser && <ResetAccess key={resetUser.user_id} user={resetUser} onClose={closeReset} />}
        <RecentActivity />
      </div>
    </AdminLayout>
  );
}

const INVITE_STATUS: Record<InviteStatus, string> = { open: "Open", used: "Used", expired: "Expired" };

export function AdminInvitesPage() {
  usePageTitle("Invites");
  const invites = useQuery(queries.adminInvites);
  const list = invites.data?.invites ?? [];
  return (
    <AdminLayout>
      <div className="admin-title">
        <div className="stack">
          <h1>Invites</h1>
          <span className="muted text-14">Invites from the last 30 days. Each invite works once.</span>
        </div>
        <CreateInvite />
      </div>
      {invites.isPending && <Loading />}
      <ErrorMessage>{invites.isError && adminLoadError(invites.error)}</ErrorMessage>
      {invites.data && list.length === 0 && <p className="muted">No invites in the last 30 days.</p>}
      {list.length > 0 && (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users scroll the table at phone width.
        <section className="table-wrap" aria-label="Invites table" tabIndex={0}>
          <table className="table">
            <caption className="visually-hidden">Invites</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Created by</th>
                <th scope="col">Created</th>
                <th scope="col">Expires</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {list.map((invite) => (
                <tr key={invite.id}>
                  <th scope="row">{invite.name}</th>
                  <td>{invite.issuer_name ?? "Host"}</td>
                  <td>{formatDate(invite.created_at)}</td>
                  <td>{formatDate(invite.expires_at)}</td>
                  <td>{INVITE_STATUS[invite.status]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </AdminLayout>
  );
}

const AUDIT_PAGE_SIZE = 100;

export function AdminAuditPage() {
  usePageTitle("Audit log");
  const audit = useInfiniteQuery({
    queryKey: ["admin", "audit", "log"],
    queryFn: ({ pageParam }) => api.audit(AUDIT_PAGE_SIZE, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_before ?? undefined,
  });
  const events = audit.data?.pages.flatMap((page) => page.events) ?? [];
  return (
    <AdminLayout>
      <div className="stack">
        <h1>Audit log</h1>
        <span className="muted text-14">
          Sign-ins, enrolments, recovery, admin actions and app connections.
        </span>
      </div>
      {audit.isPending && <Loading />}
      <ErrorMessage>{audit.isError && adminLoadError(audit.error)}</ErrorMessage>
      {audit.data && (
        <section className="panel" aria-label="Events">
          {events.length === 0 && <p className="muted text-14">No activity yet.</p>}
          <ActivityList events={events} />
          {audit.hasNextPage && (
            <div className="button-row">
              <button
                type="button"
                className="btn"
                disabled={audit.isFetchingNextPage}
                aria-busy={audit.isFetchingNextPage}
                onClick={() => audit.fetchNextPage()}
              >
                Show older events
              </button>
            </div>
          )}
        </section>
      )}
    </AdminLayout>
  );
}
