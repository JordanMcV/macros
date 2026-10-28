import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { api } from "../api/client.ts";
import type { AdminUser, InviteStatus, UserStatus } from "../api/contract.ts";
import { isApiError } from "../api/http.ts";
import { LogoMark, MoreIcon, PlusIcon } from "../components/icons.tsx";
import { ErrorMessage, IssuedLinkBox, Loading } from "../components/ui.tsx";
import { describeEvent } from "../lib/audit.ts";
import { describeError } from "../lib/errors.ts";
import { formatDate, formatShortDateTime } from "../lib/format.ts";
import { queries } from "../lib/queries.ts";
import { usePageTitle } from "../lib/title.ts";

// The admin API exists only on the tailnet listener (SDD 8.3), and only for the admin role.
function adminError(error: unknown) {
  if (isApiError(error, 404)) return "Admin pages work only on the tailnet address, port 8443.";
  if (isApiError(error, 403)) return "Your account is not an admin.";
  return describeError(error);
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

const STATUS: Record<UserStatus, { label: string; dot: string }> = {
  active: { label: "Active", dot: "status__dot" },
  disabled: { label: "Disabled", dot: "status__dot status__dot--off" },
  recovery_pending: { label: "Recovery link sent", dot: "status__dot status__dot--pending" },
};

function StatusLabel({ status }: { status: UserStatus }) {
  const { label, dot } = STATUS[status];
  return (
    <span className="status">
      <span className={dot} aria-hidden="true" />
      {label}
    </span>
  );
}

function RowActions({ user, onReset }: { user: AdminUser; onReset: (user: AdminUser) => void }) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const ref = useRef<HTMLTableCellElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (
        event instanceof KeyboardEvent ? event.key === "Escape" : !ref.current?.contains(event.target as Node)
      ) {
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
  return (
    <td className="actions" ref={ref}>
      <button
        type="button"
        className="btn btn--ghost btn--icon"
        aria-label={`Actions for ${user.name}`}
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreIcon />
      </button>
      {open && (
        <div className="row-menu" id={menuId}>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onReset(user);
            }}
          >
            Reset access
          </button>
        </div>
      )}
    </td>
  );
}

function CreateInvite() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: (inviteeName: string) => api.createInvite(inviteeName),
    onSuccess: () => {
      setName("");
      return queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) create.mutate(name.trim());
  };

  if (!open) {
    return (
      <button type="button" className="btn btn--primary" onClick={() => setOpen(true)}>
        <PlusIcon size={18} />
        Create invite
      </button>
    );
  }
  return (
    <section aria-labelledby="invite-title" className="panel">
      <h2 id="invite-title">Create an invite</h2>
      {create.data ? (
        <IssuedLinkBox label="Invite link" url={create.data.url} expiresAt={create.data.expiresAt} />
      ) : (
        <form className="stack stack--12" onSubmit={submit}>
          <div className="field">
            <label htmlFor="invitee-name">Name *</label>
            <input
              id="invitee-name"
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
            <button type="button" className="btn" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <ErrorMessage>{create.isError && adminError(create.error)}</ErrorMessage>
      {create.data && (
        <div className="button-row">
          <button type="button" className="btn" onClick={() => create.reset()}>
            Create another
          </button>
          <button type="button" className="btn" onClick={() => setOpen(false)}>
            Done
          </button>
        </div>
      )}
    </section>
  );
}

function ResetAccess({ user, onClose }: { user: AdminUser; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");
  const [touched, setTouched] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const reset = useMutation({
    mutationFn: () => api.createRecoveryLink(user.id, reason.trim()),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["admin"] }),
  });
  useEffect(() => heading.current?.focus(), []);
  const missing = touched && !reason.trim();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (reason.trim()) reset.mutate();
  };

  return (
    <section aria-labelledby="recovery-title" className="panel">
      <h2 id="recovery-title" ref={heading} tabIndex={-1}>
        Reset access for {user.name}
      </h2>
      <p className="muted text-14">
        A recovery link removes all of this user's passkeys, signs them out everywhere and disconnects their
        apps. Their diary stays.
      </p>
      {reset.data ? (
        <>
          <p className="text-14">Send the link to {user.name} directly.</p>
          <IssuedLinkBox label="Recovery link" url={reset.data.url} expiresAt={reset.data.expiresAt} />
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
              maxLength={200}
              autoComplete="off"
              aria-invalid={missing}
              aria-describedby="reason-hint"
              onChange={(event) => setReason(event.target.value)}
            />
            <span id="reason-hint" className="small muted">
              The audit log keeps this reason.
            </span>
            {missing && <ErrorMessage>Enter a reason.</ErrorMessage>}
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
          <ErrorMessage>{reset.isError && adminError(reset.error)}</ErrorMessage>
        </form>
      )}
    </section>
  );
}

function RecentActivity() {
  const activity = useQuery(queries.recentActivity);
  return (
    <section aria-labelledby="audit-title" className="panel">
      <div className="panel__head">
        <h2 id="audit-title">Recent activity</h2>
        <Link to="/admin/audit" className="text-14">
          Open audit log
        </Link>
      </div>
      {activity.isPending && <Loading />}
      <ErrorMessage>{activity.isError && adminError(activity.error)}</ErrorMessage>
      {activity.data && activity.data.events.length === 0 && (
        <p className="muted text-14">No activity yet.</p>
      )}
      <ul className="activity">
        {activity.data?.events.map((event) => (
          <li key={event.id}>
            <time dateTime={event.at}>{formatShortDateTime(event.at)}</time>
            <span>{describeEvent(event)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function AdminUsersPage() {
  usePageTitle("Users");
  const users = useQuery(queries.adminUsers);
  const [resetUser, setResetUser] = useState<AdminUser>();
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
      <ErrorMessage>{users.isError && adminError(users.error)}</ErrorMessage>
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
                <tr key={user.id}>
                  <th scope="row">{user.name}</th>
                  <td>{user.role === "admin" ? "Admin" : "Member"}</td>
                  <td className="num">{user.passkeyCount}</td>
                  <td className="num">{user.connectedAppCount}</td>
                  <td className={user.lastSignInAt ? undefined : "muted"}>
                    {user.lastSignInAt ? formatDate(user.lastSignInAt) : "Never"}
                  </td>
                  <td>
                    <StatusLabel status={user.status} />
                  </td>
                  <RowActions user={user} onReset={setResetUser} />
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <div className="panels">
        {resetUser && (
          <ResetAccess key={resetUser.id} user={resetUser} onClose={() => setResetUser(undefined)} />
        )}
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
      <ErrorMessage>{invites.isError && adminError(invites.error)}</ErrorMessage>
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
                  <td>{invite.issuerName ?? "Host"}</td>
                  <td>{formatDate(invite.createdAt)}</td>
                  <td>{formatDate(invite.expiresAt)}</td>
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

const AUDIT_PAGE_SIZE = 50;

export function AdminAuditPage() {
  usePageTitle("Audit log");
  const audit = useInfiniteQuery({
    queryKey: ["admin", "audit", "log"],
    queryFn: ({ pageParam }) => api.audit(AUDIT_PAGE_SIZE, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextBefore ?? undefined,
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
      <ErrorMessage>{audit.isError && adminError(audit.error)}</ErrorMessage>
      {audit.data && (
        <section className="panel" aria-label="Events">
          {events.length === 0 && <p className="muted text-14">No activity yet.</p>}
          <ul className="activity">
            {events.map((event) => (
              <li key={event.id}>
                <time dateTime={event.at}>{formatShortDateTime(event.at)}</time>
                <span>{describeEvent(event)}</span>
              </li>
            ))}
          </ul>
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
