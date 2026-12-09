import { SESSION_REFRESH_PATH } from "./session-contract";

/**
 * Renewing the session, coordinated by the browser. A refresh token may be presented only once, so only one tab at a
 * time may change the session: an exclusive Web Lock serialises renewals, sign-in and sign-out across the tabs of this
 * origin (the browser releases it when the holder finishes, fails or is closed). Whoever gets the lock next sends the
 * cookies the previous holder stored, and the server renews only if they still need it.
 */
const SESSION_LOCK = "cicek-session";
// A renewal that gets no answer must not hold the lock for the other tabs forever.
const RENEWAL_TIMEOUT_MS = 30_000;

export type RenewalOutcome = "ready" | "signed_out" | "unavailable";

function sessionLocks(): LockManager | undefined {
  // Missing in old browsers and outside secure contexts (HTTPS or localhost).
  return typeof navigator === "undefined" ? undefined : navigator.locks;
}

/** Runs a session change while no other tab is changing the session. */
export async function withSessionLock<T>(change: () => Promise<T>): Promise<T> {
  const locks = sessionLocks();
  return locks ? ((await locks.request(SESSION_LOCK, change)) as T) : change();
}

let renewalInThisTab: Promise<RenewalOutcome> | null = null;

/**
 * Makes sure this browser has a current access token. Without Web Locks the tabs cannot be coordinated and a second
 * presentation of the refresh token would end the session anyway, so nothing is renewed and the user signs in again.
 */
export function renewSession(): Promise<RenewalOutcome> {
  if (!sessionLocks()) return Promise.resolve("signed_out");
  renewalInThisTab ??= withSessionLock(requestRenewal).finally(() => {
    renewalInThisTab = null;
  });
  return renewalInThisTab;
}

async function requestRenewal(): Promise<RenewalOutcome> {
  try {
    const response = await fetch(SESSION_REFRESH_PATH, {
      method: "POST",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(RENEWAL_TIMEOUT_MS),
    });
    if (response.ok || response.status === 409) return "ready";
    return response.status === 401 ? "signed_out" : "unavailable";
  } catch {
    return "unavailable";
  }
}
