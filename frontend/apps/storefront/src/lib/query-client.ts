import { ApiError } from "@cicek/api-client";
import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { retryTransientOnly } from "./query-retry";
import { announceSessionChange } from "./session-signal";

/**
 * The browser's query cache holds one person's private data (account, cart, orders, delivery details). It must never outlive
 * the session it was loaded under:
 *
 *  - When any request answers "not signed in" (the session ended or was revoked and renewal failed) while the cache still
 *    holds answers, every cached answer is dropped at once and the mounted views reload. Nothing is rendered from the old
 *    session while the page is still open, e.g. the signed-in account in the header of the sign-in page of the same tab.
 *    An anonymous visitor's 401 finds nothing cached and changes nothing, and a reload that finds no data in the cache
 *    cannot trigger another reset, and a reset that is running (here or asked for by another tab) absorbs further refusals, so
 *    neither one tab nor several tabs can loop.
 *  - A successful renewal of the same session never reaches this code (the request is simply repeated), so valid state is kept.
 *  - Signing in always ends in a full page load (see hardNavigate), which starts with an empty cache; sign-out clears it.
 */
/**
 * Counts how many times this tab's private state was dropped. A request or mutation started under one epoch must not write
 * its answer into the cache after the epoch moved on: that answer belongs to a session the page no longer holds (aborting the
 * request in the browser does not undo what the server already did; this only stops its result from being shown).
 */
const epochs = new WeakMap<QueryClient, number>();

export function sessionEpoch(client: QueryClient): number {
  return epochs.get(client) ?? 0;
}

/**
 * Components that keep one person's private state in React state or in uncontrolled inputs (the checkout form: delivery
 * details, the idempotency key, the order links of a finished checkout) are keyed on this counter, so a session change
 * mounts them fresh instead of showing the previous session's state to whoever signs in next. A successful renewal of the
 * same session never reaches here, so an active form survives it.
 */
const generations = new WeakMap<QueryClient, number>();
const generationListeners = new WeakMap<QueryClient, Set<() => void>>();

export function sessionGeneration(client: QueryClient): number {
  return generations.get(client) ?? 0;
}

export function subscribeSessionGeneration(client: QueryClient, listener: () => void): () => void {
  let set = generationListeners.get(client);
  if (!set) generationListeners.set(client, (set = new Set()));
  set.add(listener);
  return () => void set.delete(listener);
}

/** The session this tab holds ended: new epoch, new generation, and no mutation (its variables, answer or error) is kept. */
function startNewSession(client: QueryClient): void {
  epochs.set(client, sessionEpoch(client) + 1);
  generations.set(client, sessionGeneration(client) + 1);
  // A mutation still running keeps going on the server (nothing is rolled back); only its result is no longer held here.
  client.getMutationCache().clear();
  generationListeners.get(client)?.forEach((listener) => listener());
}

/** Drops every cached answer and starts a new epoch. Cancels queries still in flight, so their late answers are discarded. */
export function endClientSession(client: QueryClient): Promise<void> {
  startNewSession(client);
  const running: Promise<void> = client.resetQueries().finally(() => {
    if (resets.get(client) === running) resets.delete(client);
  });
  resets.set(client, running);
  return running;
}

/** Resets in progress (started here or by another tab's signal). A refusal that comes back while one runs must not start another. */
const resets = new WeakMap<QueryClient, Promise<void>>();

/** Sign-out: forgets everything cached and starts a new epoch, so requests still in flight cannot refill the cache. */
export function clearClientSession(client: QueryClient): void {
  startNewSession(client);
  client.clear();
}

/**
 * For a mutation that writes its answer into the cache: `onMutate` remembers the epoch, `writeAnswer` skips the write if the
 * session was dropped in the meantime. Invalidating afterwards is harmless (it reloads under the current session).
 */
export function sessionBoundWrites(client: QueryClient) {
  return {
    onMutate: (): number => sessionEpoch(client),
    writeAnswer: <T>(startedIn: number | undefined, key: readonly unknown[], data: T): void => {
      if (startedIn === sessionEpoch(client)) client.setQueryData(key, data);
    },
  };
}

export function createAppQueryClient(): QueryClient {
  // One reset at a time, whoever started it (this tab's 401 or another tab's signal): a 401 that keeps coming back during the
  // reload of the active views must not start another reset, nor announce one to the other tabs, or two tabs could keep
  // resetting each other.
  let resetting = false;
  // A refusal from a query or from a mutation ("not signed in", after the renewal failed) means the same: the session is gone.
  const onRefused = (error: unknown) => {
    if (
      error instanceof ApiError &&
      error.kind === "unauthorized" &&
      !resetting &&
      !resets.has(client) &&
      holdsData(client)
    ) {
      resetting = true;
      // Other tabs share these cookies: they hold the same dead session.
      announceSessionChange();
      // Not synchronously: this runs inside the cache's own notification.
      queueMicrotask(() => void endClientSession(client).finally(() => (resetting = false)));
    }
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: onRefused }),
    mutationCache: new MutationCache({ onError: onRefused }),
    defaultOptions: {
      queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: retryTransientOnly },
    },
  });
  return client;
}

/**
 * A page restored from the back/forward cache comes back with the memory it had when the user left, possibly from before
 * a sign-out or another account's sign-in. Its cached private data is dropped and reloaded under the current session.
 */
export function resetOnRestoredPage(
  client: QueryClient,
  target: Pick<Window, "addEventListener" | "removeEventListener">,
) {
  const onPageShow = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) void endClientSession(client);
  };
  target.addEventListener("pageshow", onPageShow);
  return () => target.removeEventListener("pageshow", onPageShow);
}
function holdsData(client: QueryClient): boolean {
  return client
    .getQueryCache()
    .getAll()
    .some((query) => query.state.data !== undefined);
}
