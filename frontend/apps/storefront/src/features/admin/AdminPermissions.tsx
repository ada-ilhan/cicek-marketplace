"use client";

import { createContext, useContext } from "react";

const PermissionsContext = createContext<readonly string[]>([]);

/** Provided by `AdminShell` with the caller's permissions; the server still authorizes every request. */
export const AdminPermissionsProvider = PermissionsContext.Provider;

/** Whether the signed-in administrator-portal user holds the permission (presentation only: a control the user may not use is not offered). */
export function useAdminCan(permission: string): boolean {
  return useContext(PermissionsContext).includes(permission);
}
