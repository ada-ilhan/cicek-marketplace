"use client";

import { Alert, Button } from "@cicek/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { clearClientSession } from "@/lib/query-client";
import { announceSessionChange } from "@/lib/session-signal";
import { rememberUnconfirmedSignOut } from "@/lib/signout-notice";
import { authApi, type LogoutOutcome } from "./api";

/**
 * Signs this portal's session out (its refresh family and its cookies; other portals' sessions are independent) and
 * moves on to `redirectTo`. The same component serves the customer account page and the seller and administrator
 * navigation, so all three behave alike.
 */
export function SignOutButton({
  redirectTo,
  variant = "secondary",
}: {
  redirectTo: string;
  variant?: "primary" | "secondary";
}) {
  const { messages } = useI18n();
  const t = messages.account;
  const router = useRouter();
  const queryClient = useQueryClient();
  const [signingOut, setSigningOut] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signOut() {
    setSigningOut(true);
    setFailed(false);
    let outcome: LogoutOutcome;
    try {
      outcome = await authApi.logout();
    } catch {
      // The BFF was not reached or refused the request: the cookies are still in place, so the user is still signed in
      // and must not be shown a signed-out page.
      setFailed(true);
      setSigningOut(false);
      return;
    }

    // The browser's session is gone either way. Only the server-side revocation can be unconfirmed, and then the user is told.
    if (outcome === "unconfirmed") rememberUnconfirmedSignOut();
    clearClientSession(queryClient);
    announceSessionChange();
    router.replace(redirectTo);
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-3">
      {failed ? <Alert tone="error">{t.signOutFailed}</Alert> : null}
      <Button variant={variant} onClick={() => void signOut()} loading={signingOut}>
        {t.signOut}
      </Button>
    </div>
  );
}
