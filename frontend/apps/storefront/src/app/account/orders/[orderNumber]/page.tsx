import type { Metadata } from "next";
import { PRIVATE_PAGE_ROBOTS } from "@/lib/robots";
import { CustomerOrderDetail } from "@/features/orders/CustomerOrders";
import { SessionBound } from "@/lib/SessionBound";

type Props = { params: Promise<{ orderNumber: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: (await params).orderNumber, robots: PRIVATE_PAGE_ROBOTS };
}

export default async function OrderPage({ params }: Props) {
  const { orderNumber } = await params;
  return (
    <div className="mx-auto max-w-5xl">
      <SessionBound>
        <CustomerOrderDetail orderNumber={orderNumber} />
      </SessionBound>
    </div>
  );
}
