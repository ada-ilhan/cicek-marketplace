import { useMemo, useRef } from "react";

/**
 * Synchronous guard against a consequential action being started twice before the busy state has rendered (double click,
 * Enter held down, two handlers in one tick). `begin()` is true for the first caller only; `release()` must run when the
 * action settles (for a mutation: `onSettled`). `run()` starts the action and releases the guard if starting it throws, so
 * an exception can never leave the control locked. Client-side only: the server remains the authority on idempotency.
 */
export function useSingleFlight() {
  const busy = useRef(false);
  return useMemo(
    () => ({
      begin(): boolean {
        if (busy.current) return false;
        busy.current = true;
        return true;
      },
      release(): void {
        busy.current = false;
      },
      run(start: () => void): void {
        if (busy.current) return;
        busy.current = true;
        try {
          start();
        } catch (error) {
          busy.current = false;
          throw error;
        }
      },
    }),
    [],
  );
}
