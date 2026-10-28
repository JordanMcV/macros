import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { captureBootLocation } from "../lib/boot.ts";
import { createQueryClient } from "../queryClient.ts";
import { createAppRouter } from "../router.tsx";

// Renders the whole app at a URL, as main.tsx does, with the real router on the jsdom history.
export function renderApp(url: string) {
  window.history.replaceState(null, "", url);
  captureBootLocation();
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
  const router = createAppRouter(queryClient);
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...view, router, queryClient, user };
}

export const ACCOUNT = { user_id: "u1", display_name: "Jordan", role: "admin", time_zone: "Europe/Dublin" };

// What Better Auth's passkey verification answers on a sign-in without an OAuth request.
export const SESSION = {
  session: { id: "s1", userId: "u1", expiresAt: "2026-11-30T00:00:00.000Z" },
  user: { id: "u1", name: "Jordan" },
};
