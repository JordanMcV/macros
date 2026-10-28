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
import { isApiError } from "./api/http.ts";
import { Brand, ErrorMessage } from "./components/ui.tsx";
import { bootSearchFor } from "./lib/boot.ts";
import { describeError } from "./lib/errors.ts";
import { focusPageHeading, useOnChange } from "./lib/focus.ts";
import { queries } from "./lib/queries.ts";
import { parseSearch, stringifySearch } from "./lib/search.ts";
import { AccountPage } from "./pages/Account.tsx";
import { AdminAuditPage, AdminInvitesPage, AdminUsersPage } from "./pages/Admin.tsx";
import { ConsentPage } from "./pages/Consent.tsx";
import { ErrorPage } from "./pages/Error.tsx";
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

// GET /api/account is the session check: it also refuses a suspended user and a session from
// before a recovery (the auth epoch), which /get-session alone does not show.
async function signedIn(context: RouterContext) {
  try {
    return await context.queryClient.ensureQueryData(queries.account);
  } catch (error) {
    if (isApiError(error, 401)) return undefined;
    throw error;
  }
}

// Pages behind a session send the user to sign-in, and back here afterwards.
async function requireSession(context: RouterContext, href: string) {
  if (!(await signedIn(context))) throw redirect({ to: "/sign-in", search: { next: href } });
}

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: async ({ context }) => {
    throw redirect({ to: (await signedIn(context)) ? "/account" : "/sign-in", replace: true });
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

// Better Auth's error page (onAPIError.errorURL defaults to <baseURL>/error).
const errorRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/error",
  component: function ErrorRoute() {
    return <ErrorPage search={useLocation().searchStr} />;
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
  errorRoute,
  accountRoute,
  adminRoute.addChildren([adminUsersRoute, adminInvitesRoute, adminAuditRoute]),
]);

// The app's routes answer 401 "unauthenticated" when the session ends, for example after a
// recovery or a suspension elsewhere. Any such answer sends the user to sign-in, and back here
// afterwards. Better Auth's own 401s on sign-in carry other codes, and consent handles its own.
const SIGNED_OUT_ELSEWHERE = new Set(["/sign-in", "/consent"]);

function signOutOnUnauthenticated(queryClient: QueryClient, router: ReturnType<typeof buildRouter>) {
  const onError = (error: unknown) => {
    const { pathname, href } = router.state.location;
    if (!isApiError(error, 401) || error.code !== "unauthenticated" || SIGNED_OUT_ELSEWHERE.has(pathname))
      return;
    void router
      .navigate({ to: "/sign-in", search: { next: href }, replace: true })
      .then(() => queryClient.removeQueries());
  };
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "error") onError(event.action.error);
  });
  queryClient.getMutationCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "error") onError(event.action.error);
  });
}

function buildRouter(queryClient: QueryClient, history?: RouterHistory) {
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

export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
  const router = buildRouter(queryClient, history);
  signOutOnUnauthenticated(queryClient, router);
  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
