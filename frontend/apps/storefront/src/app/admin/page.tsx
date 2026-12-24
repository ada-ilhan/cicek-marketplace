import type { Metadata } from "next";
import { PRIVATE_PAGE_ROBOTS } from "@/lib/robots";
import { AdminOverviewView } from "@/features/admin/AdminOverviewView";
import { AdminShell } from "@/features/admin/AdminShell";
import { adminPermissions } from "@/features/admin/permissions";
import { getRequestI18n } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: (await getRequestI18n()).messages.admin.nav.overview,
    robots: PRIVATE_PAGE_ROBOTS,
  };
}

export default async function Page() {
  return (
    <AdminShell permission={adminPermissions.overview}>
      <AdminOverviewView />
    </AdminShell>
  );
}
