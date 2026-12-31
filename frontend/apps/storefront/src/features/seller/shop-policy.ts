import type { ShopManagement } from "@cicek/api-client";

/**
 * Presentation mirror of the backend's shop rules (Cicek.Domain.Shops.ShopOperationPolicy and ShopRolePermissions). The
 * backend stays authoritative and every operation is checked there again; this module only decides which controls and
 * explanations the seller interface shows, so a signed-in user is never shown an operation the shop cannot perform.
 * `shop-policy.test.ts` enumerates every status, operation and role.
 */
export type ShopStatus = ShopManagement["status"];
export type ShopRole = NonNullable<ShopManagement["myRole"]>;
export type ShopOperation = "manageProfile" | "manageMedia" | "manageCatalog" | "fulfilOrders";
export type ShopPermission = "viewShop" | "manageProfile" | "manageCatalog" | "manageOrders";

/** Status rule (ShopOperationPolicy.Allows). */
export function shopOperationAllowed(status: ShopStatus, operation: ShopOperation): boolean {
  switch (operation) {
    case "manageProfile":
    case "manageMedia":
      return (
        status === "PendingApproval" || status === "Rejected" || status === "Active" || status === "Inactive"
      );
    case "manageCatalog":
    case "fulfilOrders":
      return status === "Active" || status === "Inactive";
  }
}

/** Role rule (ShopRolePermissions.Allows): owners may do everything, staff run catalogue and orders but not the profile. */
export function rolePermits(role: ShopRole | null, permission: ShopPermission): boolean {
  if (role === "Owner") return true;
  if (role === "Staff") return permission !== "manageProfile";
  return false;
}

export type Blocker = "role" | "status";

export interface ShopCapabilities {
  /** Edit the profile and its image (owner, status allows). */
  editProfile: boolean;
  /** Create and change products, stock and availability, and upload their images. */
  manageCatalog: boolean;
  /** Move orders through the shop-side workflow. */
  fulfilOrders: boolean;
  /** Owner of a rejected shop: send the application again. */
  resubmit: boolean;
  /** Owner of an open shop: close it temporarily. */
  close: boolean;
  /** Owner of a temporarily closed shop: open it again. */
  open: boolean;
  /** Why an unavailable area is unavailable (null = it is available). The role is named first: it cannot change. */
  profileBlockedBy: Blocker | null;
  catalogBlockedBy: Blocker | null;
  ordersBlockedBy: Blocker | null;
}

function blocker(
  role: ShopRole | null,
  permission: ShopPermission,
  allowedByStatus: boolean,
): Blocker | null {
  if (!rolePermits(role, permission)) return "role";
  return allowedByStatus ? null : "status";
}

export function shopCapabilities(shop: Pick<ShopManagement, "status" | "myRole">): ShopCapabilities {
  const { status, myRole: role } = shop;
  const profileBlockedBy = blocker(role, "manageProfile", shopOperationAllowed(status, "manageProfile"));
  const catalogBlockedBy = blocker(role, "manageCatalog", shopOperationAllowed(status, "manageCatalog"));
  const ordersBlockedBy = blocker(role, "manageOrders", shopOperationAllowed(status, "fulfilOrders"));
  const owner = rolePermits(role, "manageProfile");
  return {
    editProfile: profileBlockedBy === null,
    manageCatalog: catalogBlockedBy === null,
    fulfilOrders: ordersBlockedBy === null,
    resubmit: owner && status === "Rejected",
    close: owner && status === "Active",
    open: owner && status === "Inactive",
    profileBlockedBy,
    catalogBlockedBy,
    ordersBlockedBy,
  };
}

/** Attention order for the shop list: what the owner has to act on comes first. */
const ATTENTION: Record<ShopStatus, number> = {
  Rejected: 0,
  Suspended: 1,
  PendingApproval: 2,
  Inactive: 3,
  Active: 4,
};

export function sortByAttention<T extends { status: ShopStatus; name: string }>(shops: readonly T[]): T[] {
  return [...shops].sort((a, b) => ATTENTION[a.status] - ATTENTION[b.status] || a.name.localeCompare(b.name));
}

/** One pending application per applicant: while any of the user's own shops awaits approval a new one is refused (409). */
export function hasPendingApplication(shops: readonly Pick<ShopManagement, "status" | "myRole">[]): boolean {
  return shops.some((shop) => shop.myRole === "Owner" && shop.status === "PendingApproval");
}
