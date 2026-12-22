"use client";

import { Button } from "@cicek/ui";
import { usePathname } from "next/navigation";
import { useEffect, useSyncExternalStore } from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { noticeStore } from "@/lib/signout-notice";

/**
 * Tells the user, once, that a sign-out ended this device's session but the server could not confirm it ended its own.
 * The live region is always in the page and filled after mount, so screen readers announce it reliably. It does not move
 * focus and does not disappear by itself.
 */
export function SessionNotice() {
  const { messages } = useI18n();
  const t = messages.sessionNotice;
  const visible = useSyncExternalStore(noticeStore.subscribe, noticeStore.snapshot, () => false);

  // The layout stays mounted across client-side navigation, so the hint is looked for again whenever the page changes.
  const pathname = usePathname();
  useEffect(() => {
    noticeStore.pickUp();
  }, [pathname]);

  return (
    <div role="status" aria-live="polite">
      {visible ? (
        <div className="mx-auto mt-6 w-full max-w-5xl rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-900">
          <p className="font-semibold">{t.signOutUnconfirmedTitle}</p>
          <p className="mt-1">{t.signOutUnconfirmed}</p>
          <div className="mt-3">
            <Button variant="secondary" onClick={() => noticeStore.dismiss()}>
              {t.dismiss}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
