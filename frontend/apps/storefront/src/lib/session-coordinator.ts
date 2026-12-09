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
// A tab can be reloaded or closed while its renewal is on the way. The request goes on (keepalive) and its cookies are
// still stored, but the lock is released at once. This marker (a start time, nothing secret) tells the next holder to
// give that answer time to arrive instead of presenting the same refresh token again.
const PENDING_KEY = "cicek-session-renewal-started";
const ABANDONED_RENEWAL_MS = 5_000;

export type RenewalOutcome = "ready" | "signed_out" | "unavailable";

function sessionLocks(): LockManager | undefined {
  // Missing in old browsers and outside secure contexts (HTTPS or localhost).
  return typeof navigator === "undefined" ? undefined : navigator.locks;
}

/** Runs a session change while no other tab is changing the session. */
export async function withSessionLock<T>(change: () => Promise<T>): Promise<T> {
  const locks = sessionLocks();
  if (!locks) return change();
  return (await locks.request(SESSION_LOCK, async () => {
    await letAnAbandonedRenewalFinish();
    return change();
  })) as T;
}

/** Only the holder of the lock sets the marker and removes it again, so finding one means its owner went away. */
async function letAnAbandonedRenewalFinish(): Promise<void> {
  const started = Number(marker((storage) => storage.getItem(PENDING_KEY)) ?? Number.NaN);
  if (Number.isNaN(started)) return;
  const remaining = Math.min(started + ABANDONED_RENEWAL_MS - Date.now(), ABANDONED_RENEWAL_MS);
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  marker((storage) => storage.removeItem(PENDING_KEY));
}

/** Storage can be unavailable (blocked or private mode); coordination then works without the marker. */
function marker<T>(access: (storage: Storage) => T): T | undefined {
  try {
    return access(globalThis.localStorage);
  } catch {
    return undefined;
  }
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
  marker((storage) => storage.setItem(PENDING_KEY, String(Date.now())));
  try {
    const response = await fetch(SESSION_REFRESH_PATH, {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(RENEWAL_TIMEOUT_MS),
    });
    if (response.ok || response.status === 409) return "ready";
    return response.status === 401 ? "signed_out" : "unavailable";
  } catch {
    return "unavailable";
  } finally {
    marker((storage) => storage.removeItem(PENDING_KEY));
  }
}
