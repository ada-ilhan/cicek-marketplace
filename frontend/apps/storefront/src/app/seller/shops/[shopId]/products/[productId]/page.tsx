import type { Metadata } from "next";
import { PRIVATE_PAGE_ROBOTS } from "@/lib/robots";
import { ProductForm } from "@/features/seller/ShopProducts";
import { getRequestI18n } from "@/lib/i18n/server";

type Props = { params: Promise<{ shopId: string; productId: string }> };

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getRequestI18n()).messages.market.seller.title, robots: PRIVATE_PAGE_ROBOTS };
}

export default async function Page({ params }: Props) {
  const { shopId, productId } = await params;
  return (
    <div className="mx-auto max-w-5xl">
      <ProductForm shopId={shopId} productId={productId} />
    </div>
  );
}
