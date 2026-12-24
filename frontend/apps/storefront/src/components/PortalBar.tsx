"use client";

import { buttonClasses } from "@cicek/ui";
import Link from "next/link";
import type { ReactNode } from "react";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";
import { NavLink } from "@/components/NavLink";
import { useCurrentUser } from "@/features/auth/api";
import { SignOutButton } from "@/features/auth/SignOutButton";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { PortalNavigation } from "@/lib/portal-navigation";

/**
 * Which account this portal's session belongs to. The seller and administrator portals have no account page, and each
 * portal holds its own independent session, so the signed-in account is shown next to sign-out. Display only: it comes from
 * the same current-user request the rest of the portal uses, and the API authorizes everything.
 */
function CurrentAccount() {
  const me = useCurrentUser();
  const email = me.data?.email;
  if (!email) return null;
  return (
    <span className="hidden max-w-56 truncate text-ink-600 sm:inline" title={email}>
      {email}
    </span>
  );
}

/**
 * The header row of the seller and administrator portals: identity, the few links these portals have, sign-out and the
 * language. Nothing is collapsed, so sign-out and language stay reachable on a phone. The administrator sections are
 * navigated inside the page (AdminShell), filtered by the caller's permissions; there is no cross-portal link here.
 */
export function PortalBar({
  signedIn,
  navigation,
  brand,
}: {
  signedIn: boolean;
  navigation: PortalNavigation;
  brand: ReactNode;
}) {
  const { messages } = useI18n();
  const seller = navigation.portal === "seller";

  return (
    <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
      {brand}
      <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
        {seller ? (
          <nav aria-label={messages.nav.sellerNavLabel}>
            <ul className="flex flex-wrap items-center gap-1">
              {signedIn ? (
                <li>
                  <NavLink href="/seller">{messages.market.seller.myShops}</NavLink>
                </li>
              ) : (
                <>
                  <li>
                    <NavLink href="/login">{messages.nav.signIn}</NavLink>
                  </li>
                  {navigation.registration && (
                    <li>
                      <Link href="/register" className={buttonClasses("primary")}>
                        {messages.nav.register}
                      </Link>
                    </li>
                  )}
                </>
              )}
            </ul>
          </nav>
        ) : null}
        {!seller && !signedIn ? <NavLink href="/login">{messages.nav.signIn}</NavLink> : null}
        {signedIn ? <CurrentAccount /> : null}
        {signedIn ? <SignOutButton redirectTo="/login" /> : null}
        <LocaleSwitcher />
      </div>
    </div>
  );
}
