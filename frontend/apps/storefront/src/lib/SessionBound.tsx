"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Fragment, useCallback, useSyncExternalStore, type ReactNode } from "react";
import { sessionGeneration, subscribeSessionGeneration } from "@/lib/query-client";

/**
 * Mounts its children fresh whenever this tab's session ends or is replaced (see `startNewSession`), so form fields, errors,
 * results and idempotency keys held in component state cannot be seen or reused by the next account.
 */
export function SessionBound({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionGeneration(client, listener),
    [client],
  );
  const generation = useSyncExternalStore(
    subscribe,
    () => sessionGeneration(client),
    () => 0,
  );
  return <Fragment key={generation}>{children}</Fragment>;
}
