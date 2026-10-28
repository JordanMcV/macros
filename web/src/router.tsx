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
import { bootSearchFor } from "./lib/boot.ts";
import { describeError } from "./lib/errors.ts";
import { focusPageHeading, useOnChange } from "./lib/focus.ts";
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

const useLocation = () => useRouterState({ select: (state) => state.location });

// After each navigation inside the SPA, focus moves to the new page's heading, so keyboard and
// screen reader users start on the new content. The first page load keeps the browser's default.
function RootLayout() {
  const href = useRouterState({ select: (state) => state.resolvedLocation?.href ?? "" });
  useOnChange(href, (previous) => {
    if (previous) focusPageHeading();
  });
  return <Outlet />;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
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
    const location = useLocation();
    const next = new URLSearchParams(location.searchStr).get("next") ?? undefined;
    return <SignInPage search={bootSearchFor(location.pathname)} next={next} />;
  },
});

const consentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/consent",
  component: function ConsentRoute() {
    return <ConsentPage search={bootSearchFor(useLocation().pathname)} />;
  },
});

// Invite, device link, recovery, and bootstrap links all open here; the server says which kind.
const linkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/link",
  component: RedeemPage,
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
  linkRoute,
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
