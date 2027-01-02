"use client";

import type { ShopManagement } from "@cicek/api-client";
import { Alert } from "@cicek/ui";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { shopCapabilities, type Blocker } from "./shop-policy";

export type RestrictedArea = "profile" | "catalog" | "orders";

/**
 * Explains why an area of the shop cannot be used right now (status or role), or renders nothing when it can. The text only
 * describes the rule; the backend refuses the operations on its own.
 */
export function ShopRestrictionNotice({ shop, area }: { shop: ShopManagement; area: RestrictedArea }) {
  const t = useI18n().messages.market.seller;
  const capabilities = shopCapabilities(shop);
  const blocked: Blocker | null =
    area === "profile"
      ? capabilities.profileBlockedBy
      : area === "catalog"
        ? capabilities.catalogBlockedBy
        : capabilities.ordersBlockedBy;
  if (blocked === null) return null;
  if (blocked === "role") return <Alert tone="info">{t.ownerOnlyProfile}</Alert>;
  // Staff cannot edit the profile or resubmit, so they get the status without the owner's guidance.
  if (shop.myRole === "Staff" && (shop.status === "PendingApproval" || shop.status === "Rejected")) {
    return <Alert tone="info">{t.restrictedNotApproved}</Alert>;
  }
  switch (shop.status) {
    case "PendingApproval":
      return <Alert tone="info">{t.restrictedPending}</Alert>;
    case "Rejected":
      return <Alert tone="info">{t.restrictedRejected}</Alert>;
    case "Suspended":
      return <Alert tone="warning">{t.restrictedSuspended}</Alert>;
    default:
      return null;
  }
}
