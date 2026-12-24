import type { Metadata } from "next";
import { PRIVATE_PAGE_ROBOTS } from "@/lib/robots";
import { AdminOrderDetail } from "@/features/admin/AdminOrders";
import { AdminShell } from "@/features/admin/AdminShell";
import { adminPermissions } from "@/features/admin/permissions";
import { getRequestI18n } from "@/lib/i18n/server";

type Props = { params: Promise<{ orderNumber: string }> };

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: (await getRequestI18n()).messages.admin.nav.orders,
    robots: PRIVATE_PAGE_ROBOTS,
  };
}

export default async function Page({ params }: Props) {
  const { orderNumber } = await params;
  return (
    <AdminShell permission={adminPermissions.orders}>
      <AdminOrderDetail orderNumber={orderNumber} />
    </AdminShell>
  );
}
