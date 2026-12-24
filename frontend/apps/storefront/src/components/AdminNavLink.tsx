"use client";

import { NavLink } from "@/components/NavLink";
import { useCurrentUser } from "@/features/auth/api";
import { useI18n } from "@/lib/i18n/I18nProvider";

/**
 * Shows the administration link only to users the API reports as having administrative permissions (UX only), and only
 * where the administrator portal is reachable (`href` is null when it is not configured or not linked from here).
 */
export function AdminNavLink({ href }: { href: string | null }) {
  const me = useCurrentUser();
  const { messages } = useI18n();
  if (!href || !me.data?.permissions.includes("admin.overview.read")) return null;
  return (
    <li>
      <NavLink href={href}>{messages.market.nav.admin}</NavLink>
    </li>
  );
}
