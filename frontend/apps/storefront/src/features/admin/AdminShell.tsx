"use client";

import { ApiError } from "@cicek/api-client";
import { Card, EmptyState, ErrorState, Spinner } from "@cicek/ui";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { CollapsibleNav } from "@/components/CollapsibleNav";
import { NavLink } from "@/components/NavLink";
import { isNotAdmitted, useCurrentUser } from "@/features/auth/api";
import { NotAdmittedNotice } from "@/features/auth/NotAdmittedNotice";
import { format } from "@/lib/format";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { AdminPermissionsProvider } from "./AdminPermissions";
import { adminPermissions } from "./permissions";

/**
 * Administrator area frame: loads the caller's permissions, shows an access-denied page when the required permission is
 * missing (or the session is gone), and renders navigation limited to what the caller may use. This is a usability
 * layer only; every API call is authorized again on the server.
 */
export function AdminShell({ permission, children }: { permission: string; children: ReactNode }) {
  const { messages } = useI18n();
  const t = messages.admin;
  const pathname = usePathname();
  const me = useCurrentUser();

  if (me.isPending) {
    return (
      <Card className="flex justify-center py-16">
        <Spinner label={messages.market.common.loading} />
      </Card>
    );
  }

  if (isNotAdmitted(me.error)) {
    return <NotAdmittedNotice redirectTo="/login" />;
  }

  if (me.isError && !(me.error instanceof ApiError && me.error.kind === "unauthorized")) {
    return (
      <ErrorState
        title={messages.market.common.loadError}
        onRetry={() => void me.refetch()}
        retryLabel={messages.market.common.retry}
      />
    );
  }

  const permissions = me.data?.permissions ?? [];
  const links = [
    { href: "/admin", label: t.nav.overview, permission: adminPermissions.overview },
    { href: "/admin/shops", label: t.nav.shops, permission: adminPermissions.shops },
    { href: "/admin/orders", label: t.nav.orders, permission: adminPermissions.orders },
    { href: "/admin/categories", label: t.nav.categories, permission: adminPermissions.categories },
    { href: "/admin/users", label: t.nav.users, permission: adminPermissions.users },
    { href: "/admin/system", label: t.nav.system, permission: adminPermissions.systemStatus },
  ].filter((link) => permissions.includes(link.permission));

  if (me.isError) {
    // No valid session: signing in again is the way forward.
    return (
      <EmptyState
        title={t.accessDenied.title}
        description={t.accessDenied.description}
        action={
          <Link
            href={`/login?next=${encodeURIComponent(pathname)}`}
            className="font-medium text-brand-700 hover:underline"
          >
            {t.accessDenied.signIn}
          </Link>
        }
      />
    );
  }

  if (!permissions.includes(permission)) {
    // Signed in, but the role does not include this page: never offer signing in; point to a page the role may use.
    const destination = links[0];
    return (
      <EmptyState
        title={t.accessDenied.title}
        description={t.accessDenied.forbiddenDescription}
        action={
          destination ? (
            <Link href={destination.href} className="font-medium text-brand-700 hover:underline">
              {format(t.accessDenied.goTo, { page: destination.label })}
            </Link>
          ) : undefined
        }
      />
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <CollapsibleNav
        brand={<span className="font-display text-xl font-bold">{t.title}</span>}
        label={messages.nav.adminNavLabel}
        toggleLabel={messages.market.nav.menu}
        className="border-b border-border pb-3"
      >
        {links.map((link) => (
          <li key={link.href}>
            <NavLink href={link.href} exact={link.href === "/admin"}>
              {link.label}
            </NavLink>
          </li>
        ))}
      </CollapsibleNav>
      <AdminPermissionsProvider value={permissions}>{children}</AdminPermissionsProvider>
    </div>
  );
}
