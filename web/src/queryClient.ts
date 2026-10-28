import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api/http.ts";

// Client errors do not get better on retry. Network errors and 5xx get one more try.
export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (failureCount, error) =>
          failureCount < 1 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
}
