import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  type ErrorComponentProps,
  notFound,
  Outlet,
  type RouterHistory,
  redirect,
  useRouterState,
} from "@tanstack/react-router";
import { isApiError } from "./api/http.ts";
import { Brand, ErrorMessage } from "./components/ui.tsx";
import { bootSearchFor } from "./lib/boot.ts";
import { isDiaryDate, isMeal, todayIn } from "./lib/diary.ts";
import { describeError } from "./lib/errors.ts";
import { focusPageHeading, useOnChange } from "./lib/focus.ts";
import { queries } from "./lib/queries.ts";
import { parseSearch, stringifySearch } from "./lib/search.ts";
import { ToastProvider } from "./lib/writes.tsx";
import { AccountPage } from "./pages/Account.tsx";
import { AddFoodPage } from "./pages/AddFood.tsx";
import { AdminAuditPage, AdminInvitesPage, AdminUsersPage } from "./pages/Admin.tsx";
import { ConsentPage } from "./pages/Consent.tsx";
import { DiaryPage } from "./pages/Diary.tsx";
import { ErrorPage } from "./pages/Error.tsx";
import { CreateFoodPage, FoodsPage } from "./pages/Foods.tsx";
import { GoalsPage } from "./pages/Goals.tsx";
import { RedeemPage } from "./pages/Redeem.tsx";
import { PERIODS, type Period, ReportsPage } from "./pages/Reports.tsx";
import { SavedMealEditorPage } from "./pages/SavedMeals.tsx";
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
  return (
    <ToastProvider>
      <Outlet />
    </ToastProvider>
  );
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
    throw redirect({ to: (await signedIn(context)) ? "/diary" : "/sign-in", replace: true });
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

const signedInRoute = ({ context, location }: { context: RouterContext; location: { href: string } }) =>
  requireSession(context, location.href);

const searchValue = (search: Record<string, unknown>, key: string) =>
  typeof search[key] === "string" ? (search[key] as string) : undefined;

// /diary opens today in the user's profile time zone.
const diaryTodayRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/diary",
  beforeLoad: async ({ context, location }) => {
    const account = await signedIn(context);
    if (!account) throw redirect({ to: "/sign-in", search: { next: location.href } });
    throw redirect({ to: "/diary/$date", params: { date: todayIn(account.time_zone) }, replace: true });
  },
});

const diaryDayRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/diary/$date",
  beforeLoad: (options) => {
    if (!isDiaryDate(options.params.date)) throw notFound();
    return signedInRoute(options);
  },
  component: function DiaryRoute() {
    return <DiaryPage date={diaryDayRoute.useParams().date} />;
  },
});

const addFoodRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/diary/$date/add",
  beforeLoad: (options) => {
    if (!isDiaryDate(options.params.date)) throw notFound();
    return signedInRoute(options);
  },
  component: function AddFoodRoute() {
    const { date } = addFoodRoute.useParams();
    const search = addFoodRoute.useSearch() as Record<string, unknown>;
    const meal = searchValue(search, "meal");
    const tab = searchValue(search, "tab");
    return (
      <AddFoodPage
        key={`${date}-${meal}`}
        date={date}
        meal={isMeal(meal) ? meal : "breakfast"}
        tab={tab === "recent" || tab === "frequent" || tab === "mine" || tab === "saved" ? tab : "search"}
        foodId={searchValue(search, "food")}
        savedMealId={searchValue(search, "saved_meal")}
      />
    );
  },
});

const foodsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/foods",
  beforeLoad: signedInRoute,
  component: function FoodsRoute() {
    const tab = searchValue(foodsRoute.useSearch() as Record<string, unknown>, "tab");
    return <FoodsPage tab={tab === "saved" ? "saved" : "foods"} />;
  },
});

// The saved meal editor. With a date and a diary meal it came from Add food and returns there.
// The editor reads its picker from the search: `pick` (add, or an item to replace) and `replace`
// (from Add food, saved at once).
function savedMealOrigin(search: Record<string, unknown>) {
  const date = searchValue(search, "date");
  const meal = searchValue(search, "meal");
  return {
    date: date && isDiaryDate(date) ? date : undefined,
    meal: isMeal(meal) ? meal : undefined,
  };
}

const newSavedMealRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/foods/saved-meals/new",
  beforeLoad: signedInRoute,
  component: function NewSavedMealRoute() {
    const search = newSavedMealRoute.useSearch() as Record<string, unknown>;
    return <SavedMealEditorPage {...savedMealOrigin(search)} search={search} />;
  },
});

const editSavedMealRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/foods/saved-meals/$id",
  beforeLoad: signedInRoute,
  component: function EditSavedMealRoute() {
    const { id } = editSavedMealRoute.useParams();
    const search = editSavedMealRoute.useSearch() as Record<string, unknown>;
    return <SavedMealEditorPage key={id} id={id} {...savedMealOrigin(search)} search={search} />;
  },
});

const createFoodRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/foods/new",
  beforeLoad: signedInRoute,
  component: function CreateFoodRoute() {
    const search = createFoodRoute.useSearch() as Record<string, unknown>;
    const date = searchValue(search, "date");
    const meal = searchValue(search, "meal");
    const barcode = searchValue(search, "barcode");
    return (
      <CreateFoodPage
        date={date && isDiaryDate(date) ? date : undefined}
        meal={isMeal(meal) ? meal : undefined}
        barcode={barcode && /^\d{8,14}$/.test(barcode) ? barcode : undefined}
      />
    );
  },
});

const goalsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/goals",
  beforeLoad: signedInRoute,
  component: GoalsPage,
});

const reportsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/reports",
  beforeLoad: signedInRoute,
  component: function ReportsRoute() {
    const days = Number(searchValue(reportsRoute.useSearch() as Record<string, unknown>, "days"));
    return <ReportsPage period={PERIODS.includes(days as Period) ? (days as Period) : 7} />;
  },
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
  diaryTodayRoute,
  diaryDayRoute,
  addFoodRoute,
  foodsRoute,
  createFoodRoute,
  newSavedMealRoute,
  editSavedMealRoute,
  goalsRoute,
  reportsRoute,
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
    // The session is gone, so a page's guard against leaving unsaved changes cannot hold the user.
    void router
      .navigate({ to: "/sign-in", search: { next: href }, replace: true, ignoreBlocker: true })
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
