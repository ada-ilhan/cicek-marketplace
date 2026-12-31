import type { ReactNode } from "react";
import { requirePortal } from "@/lib/portal-page-guard";
import { SessionBound } from "@/lib/SessionBound";

// Defense in depth behind proxy.ts: these pages belong to the seller portal only.
// SessionBound: forms, drafts, reasons and order results held in the page belong to the session that was; when this
// tab's session ends or is replaced, the seller pages mount fresh instead of showing them to the next account.
export default function Layout({ children }: { children: ReactNode }) {
  requirePortal("seller");
  return <SessionBound>{children}</SessionBound>;
}
