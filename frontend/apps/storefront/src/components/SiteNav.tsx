"use client";

import { buttonClasses } from "@cicek/ui";
import Link from "next/link";
import type { ReactNode } from "react";
import { AdminNavLink } from "@/components/AdminNavLink";
import { CollapsibleNav } from "@/components/CollapsibleNav";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";
import { NavLink } from "@/components/NavLink";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { PortalNavigation } from "@/lib/portal-navigation";

/**
 * The storefront's main navigation (customer portal). From the `md` breakpoint it is a horizontal bar; on phones it collapses
 * behind a menu button. The seller and administrator portals use `PortalBar` instead, so this never offers a cross-portal
 * shortcut beyond the links `navigation` allows.
 */
export function SiteNav({
  signedIn,
  navigation,
  brand,
}: {
  signedIn: boolean;
  navigation: PortalNavigation;
  brand: ReactNode;
}) {
  const { messages } = useI18n();
  const t = messages.market.nav;

  return (
    <CollapsibleNav
      brand={brand}
      label={messages.nav.mainLabel}
      toggleLabel={t.menu}
      className="mx-auto max-w-5xl px-4 py-3"
    >
      {navigation.customerPages && (
        <>
          <li>
            <NavLink href="/products">{t.products}</NavLink>
          </li>
          <li>
            <NavLink href="/shops">{t.shops}</NavLink>
          </li>
        </>
      )}
      {signedIn ? (
        <>
          {navigation.customerPages && (
            <>
              <li>
                <NavLink href="/cart">{t.cart}</NavLink>
              </li>
              <li>
                <NavLink href="/account/orders">{t.orders}</NavLink>
              </li>
            </>
          )}
          {navigation.sellerHref && (
            <li>
              <NavLink href={navigation.sellerHref}>{t.seller}</NavLink>
            </li>
          )}
          <AdminNavLink href={navigation.adminHref} />
          <li>
            <NavLink href="/account" exact>
              {messages.nav.account}
            </NavLink>
          </li>
        </>
      ) : (
        <>
          <li>
            <NavLink href="/login">{messages.nav.signIn}</NavLink>
          </li>
          {navigation.registration && (
            <li>
              <Link href="/register" className={buttonClasses("primary", "w-full md:w-auto")}>
                {messages.nav.register}
              </Link>
            </li>
          )}
        </>
      )}
      <li className="px-3 py-2 md:p-0">
        <LocaleSwitcher />
      </li>
    </CollapsibleNav>
  );
}
