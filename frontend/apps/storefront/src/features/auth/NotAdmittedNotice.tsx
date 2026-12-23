"use client";

import { EmptyState } from "@cicek/ui";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { renewSession } from "@/lib/session-coordinator";
import { SignOutButton } from "./SignOutButton";

/**
 * Shown when the BFF says this portal does not admit the signed-in identity (`portal.not_admitted`). Nothing privileged is
 * rendered, and the session is ended instead of left lingering: one coordinated renewal makes the refresh route re-check
 * admission, which revokes the session family and clears this portal's cookies when the identity is still refused. A session
 * that turns out to be admitted after all (a transient answer) is simply kept. Where no coordinated renewal is possible (no Web Locks) nothing is contacted and only the button ends the session. The button remains for a manual sign-out.
 */
export function NotAdmittedNotice({ redirectTo }: { redirectTo: string }) {
  const { messages } = useI18n();
  const router = useRouter();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void renewSession().then((outcome) => {
      if (outcome !== "signed_out") return;
      // The server confirmed the end of the session (or no renewal is possible in this browser): let the server-rendered
      // navigation catch up. The query cache is deliberately NOT cleared: that would put the current-user query back to pending,
      // unmount this notice and, where renewal is impossible (no Web Locks), loop on the same refusal.
      router.refresh();
    });
  }, [router]);

  return (
    <EmptyState
      title={messages.account.notAdmittedTitle}
      description={messages.account.notAdmittedDescription}
      action={<SignOutButton redirectTo={redirectTo} />}
    />
  );
}
