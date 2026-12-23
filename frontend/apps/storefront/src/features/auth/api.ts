import type { CurrentUser } from "@cicek/api-client";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@cicek/api-client";
import { bffFetch } from "@/lib/bff-client";
import { PORTAL_NOT_ADMITTED, SESSION_LOGOUT_UNCONFIRMED } from "@/lib/session-contract";
import { withSessionLock } from "@/lib/session-coordinator";
import type { LoginValues, RegisterValues } from "./schemas";

export const currentUserKey = ["current-user"] as const;

/**
 * "confirmed": the server ended the session. "unconfirmed": the BFF cleared this browser's cookies but the server could not
 * confirm the revocation. Any other failure is thrown: the BFF was not reached or refused the request, the cookies are
 * still in place, and nothing may claim the user is signed out.
 */
export type LogoutOutcome = "confirmed" | "unconfirmed";

async function logout(): Promise<LogoutOutcome> {
  try {
    await withSessionLock(() => bffFetch<void>("/api/auth/logout", { method: "POST" }));
    return "confirmed";
  } catch (error) {
    if (error instanceof ApiError && error.status === 503 && error.code === SESSION_LOGOUT_UNCONFIRMED) {
      return "unconfirmed";
    }
    throw error;
  }
}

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
  logout,
  currentUser: () => bffFetch<CurrentUser>("/api/bff/v1/me"),
};

/** The BFF refused the answer because this portal does not admit the signed-in identity (nothing to retry). */
export function isNotAdmitted(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403 && error.code === PORTAL_NOT_ADMITTED;
}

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
