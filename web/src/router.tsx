import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  type ErrorComponentProps,
  Outlet,
  type RouterHistory,
  redirect,
  useRouterState,
} from "@tanstack/react-router";
import { Brand, ErrorMessage } from "./components/ui.tsx";
import { describeError } from "./lib/errors.ts";
import { queries } from "./lib/queries.ts";
import { parseSearch, stringifySearch } from "./lib/search.ts";
import { AccountPage } from "./pages/Account.tsx";
import { AdminAuditPage, AdminInvitesPage, AdminUsersPage } from "./pages/Admin.tsx";
import { ConsentPage } from "./pages/Consent.tsx";
import { RedeemPage } from "./pages/Redeem.tsx";
import { SignInPage } from "./pages/SignIn.tsx";

interface RouterContext {
  queryClient: QueryClient;
}

function NotFound() {
  return (
    <main className="auth-page">
      <Brand />
      <div className="stack">
        <h1>Page not found</h1>
        <p className="lead">
          This address does not exist. <a href="/">Go to macros</a>.
        </p>
      </div>
    </main>
  );
}

function RouteError({ error, reset }: ErrorComponentProps) {
  return (
    <main className="auth-page">
      <Brand />
      <div className="stack stack--12">
        <h1>Something went wrong</h1>
        <ErrorMessage>{describeError(error)}</ErrorMessage>
        <button type="button" className="btn" onClick={reset}>
          Try again
        </button>
      </div>
    </main>
  );
}

const useSearchString = () => useRouterState({ select: (state) => state.location.searchStr });

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Outlet,
  notFoundComponent: NotFound,
  errorComponent: RouteError,
});

// Pages behind a session send the user to sign-in, and back here afterwards.
async function requireSession(context: RouterContext, href: string) {
  const session = await context.queryClient.ensureQueryData(queries.session);
  if (!session) throw redirect({ to: "/sign-in", search: { next: href } });
}

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.ensureQueryData(queries.session);
    throw redirect({ to: session ? "/account" : "/sign-in", replace: true });
  },
});

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in",
  component: function SignInRoute() {
    const search = useSearchString();
    const next = new URLSearchParams(search).get("next") ?? undefined;
    return <SignInPage search={search} next={next} />;
  },
});

const consentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/consent",
  component: function ConsentRoute() {
    return <ConsentPage search={useSearchString()} />;
  },
});

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/invite",
  component: () => <RedeemPage kind="invite" />,
});

const deviceLinkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/link",
  component: () => <RedeemPage kind="device" />,
});

const recoveryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/recover",
  component: () => <RedeemPage kind="recovery" />,
});

const accountRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/account",
  beforeLoad: ({ context, location }) => requireSession(context, location.href),
  component: AccountPage,
});

const adminRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/admin",
  beforeLoad: ({ context, location }) => requireSession(context, location.href),
});

const adminUsersRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "/",
  component: AdminUsersPage,
});
const adminInvitesRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "/invites",
  component: AdminInvitesPage,
});
const adminAuditRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "/audit",
  component: AdminAuditPage,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  signInRoute,
  consentRoute,
  inviteRoute,
  deviceLinkRoute,
  recoveryRoute,
  accountRoute,
  adminRoute.addChildren([adminUsersRoute, adminInvitesRoute, adminAuditRoute]),
]);

export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
  return createRouter({
    routeTree,
    context: { queryClient },
    history,
    parseSearch,
    stringifySearch,
    defaultPreload: false,
    scrollRestoration: true,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
