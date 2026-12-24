import { ApiError } from "@cicek/api-client";
import { QueryCache, QueryClient } from "@tanstack/react-query";
import { retryTransientOnly } from "./query-retry";

/**
 * The browser's query cache holds one person's private data (account, cart, orders, delivery details). It must never outlive
 * the session it was loaded under:
 *
 *  - When any request answers "not signed in" (the session ended or was revoked and renewal failed) while the cache still
 *    holds answers, every cached answer is dropped at once and the mounted views reload. Nothing is rendered from the old
 *    session while the page is still open, e.g. the signed-in account in the header of the sign-in page of the same tab.
 *    An anonymous visitor's 401 finds nothing cached and changes nothing, and a reload that finds no data in the cache
 *    cannot trigger another reset, so this cannot loop.
 *  - A successful renewal of the same session never reaches this code (the request is simply repeated), so valid state is kept.
 *  - Signing in always ends in a full page load (see hardNavigate), which starts with an empty cache; sign-out clears it.
 */
export function createAppQueryClient(): QueryClient {
  // One reset at a time: a 401 that keeps coming back during the reload of the active views must not start another reset.
  let resetting = false;
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error) => {
        if (error instanceof ApiError && error.kind === "unauthorized" && !resetting && holdsData(client)) {
          resetting = true;
          // Not synchronously: this runs inside the cache's own notification.
          queueMicrotask(() => void client.resetQueries().finally(() => (resetting = false)));
        }
      },
    }),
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
    if ((event as PageTransitionEvent).persisted) void client.resetQueries();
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
