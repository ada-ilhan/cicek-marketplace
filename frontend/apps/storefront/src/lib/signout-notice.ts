/**
 * A one-shot hint that survives the navigation after a sign-out whose server-side revocation could not be confirmed. It holds
 * no secret (the value is a fixed word, never a token) and is read once and removed. If storage is blocked the notice is
 * skipped: the user is signed out either way.
 *
 * Between being picked up from storage and being dismissed the hint lives in a small store that a component subscribes to.
 */
const KEY = "cicek-signout-notice";
const UNCONFIRMED = "unconfirmed";

export function rememberUnconfirmedSignOut(): void {
  try {
    window.sessionStorage.setItem(KEY, UNCONFIRMED);
  } catch {
    // Storage is unavailable: no notice, nothing else changes.
  }
}

/** Returns true once for each remembered sign-out, then forgets it. Any value other than the fixed word is ignored. */
export function consumeUnconfirmedSignOut(): boolean {
  try {
    const remembered = window.sessionStorage.getItem(KEY) === UNCONFIRMED;
    window.sessionStorage.removeItem(KEY);
    return remembered;
  } catch {
    return false;
  }
}

let showing = false;
const listeners = new Set<() => void>();

function publish(next: boolean): void {
  if (showing === next) return;
  showing = next;
  for (const listener of listeners) listener();
}

export const noticeStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: (): boolean => showing,
  /** Starts showing the notice if an unconfirmed sign-out was remembered (and forgets that memory). */
  pickUp(): void {
    if (consumeUnconfirmedSignOut()) publish(true);
  },
  dismiss(): void {
    publish(false);
  },
};
