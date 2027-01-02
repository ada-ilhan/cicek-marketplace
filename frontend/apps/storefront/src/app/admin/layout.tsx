import type { ReactNode } from "react";
import { requirePortal } from "@/lib/portal-page-guard";
import { SessionBound } from "@/lib/SessionBound";

// Defense in depth behind proxy.ts: these pages belong to the admin portal only. SessionBound remounts the whole area when
// the session ends or another account signs in, so no editor, dialog, reason or result of one administrator (or of a
// previous, more privileged session) survives into the next.
export default function Layout({ children }: { children: ReactNode }) {
  requirePortal("admin");
  return <SessionBound>{children}</SessionBound>;
}
