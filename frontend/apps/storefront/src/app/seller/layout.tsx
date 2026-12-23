import type { ReactNode } from "react";
import { requirePortal } from "@/lib/portal-page-guard";

// Defense in depth behind proxy.ts: these pages belong to the seller portal only.
export default function Layout({ children }: { children: ReactNode }) {
  requirePortal("seller");
  return children;
}
