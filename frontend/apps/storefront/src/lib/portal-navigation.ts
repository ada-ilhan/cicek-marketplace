import { decideRoute, portalHome } from "@/lib/portal-policy";
import { safeRedirectPath } from "@/lib/security";
import type { Portal, SinglePortal } from "@/lib/server-config";

/** What the shared header and footer may link to in this deployment. Plain data, so it can be passed to client components. */
export interface PortalNavigation {
  /** The portal this deployment serves (from the validated configuration), as plain data for the chrome and client components. */
  readonly portal: Portal;
  /** Where to go after signing in when no valid `next` was given. */
  readonly home: string;
  /** Whether the customer pages (catalog, cart, orders, account) are served here. */
  readonly customerPages: boolean;
  /** Whether the registration page is served here. */
  readonly registration: boolean;
  /** Link to the seller portal (relative where it is this deployment), or null when it is not available. */
  readonly sellerHref: string | null;
  /** Link to the administrator portal, or null when it is not available. */
  readonly adminHref: string | null;
}

/**
 * The link to a path in another portal, built only from that portal's configured origin (never from a request header).
 * Null when the origin is not configured, so a missing optional origin simply hides the link. The path must be a safe
 * in-application path; no query, credentials or tokens are ever added.
 */
export function crossPortalHref(
  origins: Readonly<Partial<Record<SinglePortal, string>>>,
  target: SinglePortal,
  path: string,
): string | null {
  const origin = origins[target];
  if (!origin || !path.startsWith("/") || path.includes("?") || path.includes("#")) return null;
  const safe = safeRedirectPath(path, "");
  return safe === path ? `${origin}${safe}` : null;
}

/** The navigation this deployment offers, from the validated configuration only. */
export function portalNavigation(config: {
  readonly portal: Portal;
  readonly portalOrigins: Readonly<Partial<Record<SinglePortal, string>>>;
}): PortalNavigation {
  const { portal, portalOrigins } = config;
  const single = (target: SinglePortal, path: string): string | null =>
    portal === target ? path : crossPortalHref(portalOrigins, target, path);

  return {
    portal,
    home: portalHome(portal),
    // Derived from the route policy itself, so the navigation can never offer a page the portal does not serve.
    customerPages: decideRoute(portal, "GET", "/products").kind === "allow",
    registration: decideRoute(portal, "GET", "/register").kind === "allow",
    // The seller and administrator portals never link to each other; only the customer site links outward to both.
    sellerHref: portal === "admin" ? null : single("seller", "/seller"),
    adminHref: portal === "seller" ? null : single("admin", "/admin"),
  };
}
