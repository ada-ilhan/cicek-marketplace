import "server-only";
import { notFound } from "next/navigation";
import { serverConfig, type SinglePortal } from "@/lib/server-config";

/**
 * The second barrier for pages (the first is proxy.ts): renders the not-found page unless this deployment's portal is one of
 * `portals` ("all" serves every family). Called from the layout of each page family, so a page cannot render for a
 * foreign portal even if the request somehow bypassed the proxy. Kept apart from portal-guard.ts, which the proxy imports,
 * because the proxy must not pull in the page-rendering parts of next/navigation.
 */
export function requirePortal(...portals: readonly SinglePortal[]): void {
  const { portal } = serverConfig();
  if (portal !== "all" && !portals.some((p) => p === portal)) notFound();
}
