import type { CurrentUser } from "@cicek/api-client";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@cicek/api-client";
import { bffFetch } from "@/lib/bff-client";
import { withSessionLock } from "@/lib/session-coordinator";
import type { LoginValues, RegisterValues } from "./schemas";

export const currentUserKey = ["current-user"] as const;

// Sign-in and sign-out replace the session, so they take the same lock as renewals: a renewal still under way (in any
// tab) finishes first and cannot overwrite their cookies afterwards.
export const authApi = {
  login: (values: LoginValues) =>
    withSessionLock(() =>
      bffFetch<{ user: CurrentUser }>("/api/auth/login", { method: "POST", body: values }),
    ),
  register: (values: RegisterValues) =>
    withSessionLock(() =>
      bffFetch<{ user: CurrentUser }>("/api/auth/register", { method: "POST", body: values }),
    ),
  logout: () => withSessionLock(() => bffFetch<void>("/api/auth/logout", { method: "POST" })),
  currentUser: () => bffFetch<CurrentUser>("/api/bff/v1/me"),
};

/** Server state for the signed-in user. Retries only transient failures. */
export function useCurrentUser() {
  return useQuery({
    queryKey: currentUserKey,
    queryFn: authApi.currentUser,
    retry: (failureCount, error) =>
      failureCount < 2 &&
      error instanceof ApiError &&
      (error.kind === "unavailable" || error.kind === "network"),
  });
}
