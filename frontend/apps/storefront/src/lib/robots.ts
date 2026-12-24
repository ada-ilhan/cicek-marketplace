import type { Metadata } from "next";
import type { Portal } from "@/lib/server-config";

/**
 * Search-engine directives. Indexing control is a courtesy to crawlers, never an access control: every private page is also
 * protected by the portal policy, the session and the API. The robots.txt and sitemap paths are not served by any portal
 * (default-deny), so these metadata tags and the `X-Robots-Tag` header are the only crawler signals.
 */
export const NOINDEX = { index: false, follow: false } as const;

/** What a private page (account, cart, checkout, sign-in, registration, every seller and administrator page) declares. */
export const PRIVATE_PAGE_ROBOTS: NonNullable<Metadata["robots"]> = NOINDEX;

/**
 * The portal-wide default (root layout). The seller and administrator portals are never indexable, whatever a page says
 * or forgets to say; the customer portal inherits nothing here, so its public pages stay indexable.
 */
export function portalRobots(portal: Portal): Metadata["robots"] | undefined {
  switch (portal) {
    case "customer":
      return undefined;
    case "seller":
    case "admin":
      return NOINDEX;
    default: {
      // Unknown value (cannot happen with validated configuration): the restrictive answer, never the permissive one.
      const unreachable: never = portal;
      void unreachable;
      return NOINDEX;
    }
  }
}

/** The `X-Robots-Tag` response header for a portal, or null when the portal has public pages that must stay indexable. */
export function robotsHeader(portal: Portal): string | null {
  return portalRobots(portal) === undefined ? null : "noindex, nofollow";
}
