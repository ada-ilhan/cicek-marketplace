import {
  fetchRouter,
  json,
  order,
  paged,
  problem,
  testClient,
  wrapWith,
} from "@/features/seller/seller-test-support";
import { adminPermissions } from "./permissions";
import { AdminPermissionsProvider } from "./AdminPermissions";
import type { ReactNode } from "react";

/** Shared synthetic fixtures for the administrator component tests (no real data). */
export { fetchRouter, json, order, paged, problem, testClient, wrapWith };

export const ADMIN_PERMISSIONS = Object.values(adminPermissions);
export const SUPPORT_PERMISSIONS = [
  adminPermissions.systemStatus,
  adminPermissions.orders,
  adminPermissions.overview,
  adminPermissions.users,
];

export const me = (roles: string[], permissions: string[]) => ({
  id: "u1",
  email: "staff@example.com",
  roles,
  permissions,
});

export function adminShop(status: string, over: Record<string, unknown> = {}) {
  return {
    ownerEmail: "owner@example.com",
    activeProducts: 3,
    shop: {
      id: "s1",
      name: "Gül Evi",
      slug: "gul-evi",
      description: null,
      contactEmail: "g@example.com",
      contactPhone: "+994 12 000 00 00",
      addressLine: "Küçə 1",
      district: "Nəsimi",
      city: "Bakı",
      postalCode: null,
      status,
      statusReason: null,
      commissionRateBps: null,
      createdAt: "2026-10-19T10:00:00Z",
      approvedAt: null,
      myRole: null,
      version: 1,
      ...over,
    },
  };
}

/** Renders children as a user holding the given permissions (what AdminShell provides). */
export function asAdmin(children: ReactNode, permissions: readonly string[] = ADMIN_PERMISSIONS) {
  return <AdminPermissionsProvider value={permissions}>{children}</AdminPermissionsProvider>;
}
