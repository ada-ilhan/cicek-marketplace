import type { Metadata } from "next";
import { PRIVATE_PAGE_ROBOTS } from "@/lib/robots";
import { AdminShell } from "@/features/admin/AdminShell";
import { AdminSystemStatus } from "@/features/admin/AdminSystemStatus";
import { adminPermissions } from "@/features/admin/permissions";
import { getRequestI18n } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: (await getRequestI18n()).messages.admin.nav.system,
    robots: PRIVATE_PAGE_ROBOTS,
  };
}

export default function Page() {
  return (
    <AdminShell permission={adminPermissions.systemStatus}>
      <AdminSystemStatus />
    </AdminShell>
  );
}
