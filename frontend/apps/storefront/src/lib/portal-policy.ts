import { GUID, isPlainPathSegment, isWellFormedApiPath } from "@/lib/security";
import type { Portal, SinglePortal } from "@/lib/server-config";

/**
 * Which application routes and BFF operations each portal serves. Pure and table driven (the caller supplies the portal,
 * which must come from `serverConfig().portal` and nowhere else). The policy is default-deny: a route that is not listed
 * below is not served by any portal, and a listed route is served only by the portals named on it.
 *
 * This is an additional boundary in front of the API, never a replacement for its authorization.
 */

const CUSTOMER: readonly SinglePortal[] = ["customer"];
const SELLER: readonly SinglePortal[] = ["seller"];
const ADMIN: readonly SinglePortal[] = ["admin"];
const CUSTOMER_AND_SELLER: readonly SinglePortal[] = ["customer", "seller"];
const EVERY_PORTAL: readonly SinglePortal[] = ["customer", "seller", "admin"];

/** ":guid" is a canonical GUID, ":key" one plain segment (an order number or slug); anything else is a literal. */
type Token = string;

function matches(pattern: readonly Token[], segments: readonly string[]): boolean {
  if (pattern.length !== segments.length) return false;
  return pattern.every((token, index) => {
    const segment = segments[index] ?? "";
    if (token === ":guid") return GUID.test(segment);
    if (token === ":key") return isPlainPathSegment(segment);
    return token === segment; // exact and case sensitive: "Admin" is not "admin"
  });
}

function servedBy(portal: Portal, portals: readonly SinglePortal[]): boolean {
  return portals.some((p) => p === portal);
}

interface PageRule {
  readonly pattern: readonly Token[];
  readonly portals: readonly SinglePortal[];
  /** Needs a session cookie before it is shown (a UX guard; the API authorizes every request). */
  readonly session: boolean;
}

const page = (portals: readonly SinglePortal[], session: boolean, path: string): PageRule => ({
  pattern: path.split("/").filter(Boolean),
  portals,
  session,
});

/** Every page of the application. A page that is not here answers 404 in every portal. */
const PAGES: readonly PageRule[] = [
  // Shared: both the customer and the seller portal need to sign in; the administrator portal has no registration.
  page(EVERY_PORTAL, false, "/login"),
  page(CUSTOMER_AND_SELLER, false, "/register"),

  // Customer
  page(CUSTOMER, false, "/"),
  page(CUSTOMER, false, "/products"),
  page(CUSTOMER, false, "/products/:guid"),
  page(CUSTOMER, false, "/shops"),
  page(CUSTOMER, false, "/shops/:key"),
  page(CUSTOMER, true, "/cart"),
  page(CUSTOMER, true, "/checkout"),
  page(CUSTOMER, true, "/account"),
  page(CUSTOMER, true, "/account/orders"),
  page(CUSTOMER, true, "/account/orders/:key"),

  // Seller
  page(SELLER, true, "/seller"),
  page(SELLER, true, "/seller/shops/:guid"),
  page(SELLER, true, "/seller/shops/:guid/orders"),
  page(SELLER, true, "/seller/shops/:guid/orders/:key"),
  page(SELLER, true, "/seller/shops/:guid/products"),
  page(SELLER, true, "/seller/shops/:guid/products/new"),
  page(SELLER, true, "/seller/shops/:guid/products/:guid"),

  // Administrator
  page(ADMIN, true, "/admin"),
  page(ADMIN, true, "/admin/categories"),
  page(ADMIN, true, "/admin/orders"),
  page(ADMIN, true, "/admin/orders/:key"),
  page(ADMIN, true, "/admin/shops"),
  page(ADMIN, true, "/admin/shops/:guid"),
  page(ADMIN, true, "/admin/system"),
  page(ADMIN, true, "/admin/users"),
];

interface OperationRule {
  readonly methods: readonly string[];
  readonly pattern: readonly Token[];
  readonly portals: readonly SinglePortal[];
}

const operation = (portals: readonly SinglePortal[], methods: string, path: string): OperationRule => ({
  methods: methods.split("|"),
  pattern: path.split("/").filter(Boolean),
  portals,
});

/**
 * The only operations the BFF forwards, matched on the validated path (after /api/bff/) and the exact HTTP method.
 * Deliberately absent: the token endpoints (dedicated routes),
 * GET media/{id} (served by /media/{id}), PATCH and HEAD (no operation uses them).
 */
const BFF_OPERATIONS: readonly OperationRule[] = [
  // Shared by every portal
  operation(EVERY_PORTAL, "GET", "/v1/me"),
  operation(CUSTOMER_AND_SELLER, "GET", "/v1/categories"), // public; the seller's product form lists them

  // Customer
  operation(CUSTOMER, "GET", "/v1/shops"),
  operation(CUSTOMER, "GET", "/v1/shops/:key"),
  operation(CUSTOMER, "GET", "/v1/products"),
  operation(CUSTOMER, "GET", "/v1/products/:guid"),
  operation(CUSTOMER, "GET|DELETE", "/v1/cart"),
  operation(CUSTOMER, "PUT|DELETE", "/v1/cart/items/:guid"),
  operation(CUSTOMER, "POST", "/v1/checkout"),
  operation(CUSTOMER, "GET", "/v1/me/orders"),
  operation(CUSTOMER, "GET", "/v1/me/orders/:key"),
  operation(CUSTOMER, "POST", "/v1/me/orders/:key/cancel"),

  // Seller
  operation(SELLER, "POST", "/v1/shops"),
  operation(SELLER, "GET", "/v1/my/shops"),
  operation(SELLER, "GET|PUT", "/v1/my/shops/:guid"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/resubmit"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/open"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/close"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/images"),
  operation(SELLER, "GET|POST", "/v1/my/shops/:guid/products"),
  operation(SELLER, "GET|PUT", "/v1/my/shops/:guid/products/:guid"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/products/:guid/activate"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/products/:guid/deactivate"),
  operation(SELLER, "GET", "/v1/my/shops/:guid/orders"),
  operation(SELLER, "GET", "/v1/my/shops/:guid/orders/:key"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/orders/:key/accept"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/orders/:key/start-preparation"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/orders/:key/mark-ready"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/orders/:key/mark-delivered"),
  operation(SELLER, "POST", "/v1/my/shops/:guid/orders/:key/reject"),

  // Administrator
  operation(ADMIN, "GET", "/v1/admin/overview"),
  operation(ADMIN, "GET", "/v1/admin/users"),
  operation(ADMIN, "GET", "/v1/admin/system/status"), // read-only status screen; the API still requires system.status.read
  operation(ADMIN, "GET|POST", "/v1/admin/categories"),
  operation(ADMIN, "PUT", "/v1/admin/categories/:guid"),
  operation(ADMIN, "GET", "/v1/admin/shops"),
  operation(ADMIN, "GET", "/v1/admin/shops/:guid"),
  operation(ADMIN, "POST", "/v1/admin/shops/:guid/approve"),
  operation(ADMIN, "POST", "/v1/admin/shops/:guid/reject"),
  operation(ADMIN, "POST", "/v1/admin/shops/:guid/suspend"),
  operation(ADMIN, "POST", "/v1/admin/shops/:guid/reinstate"),
  operation(ADMIN, "PUT", "/v1/admin/shops/:guid/commission"),
  operation(ADMIN, "GET", "/v1/admin/orders"),
  operation(ADMIN, "GET", "/v1/admin/orders/:key"),
  operation(ADMIN, "POST", "/v1/admin/orders/:key/record-payment"),
  operation(ADMIN, "POST", "/v1/admin/orders/:key/cancel"),
];

/**
 * The dedicated session endpoints. Which accounts a portal admits is decided by the API before it issues credentials (and double checked by
 * portal-admission.ts). Administrators cannot register.
 */
const SESSION_OPERATIONS: readonly OperationRule[] = [
  operation(EVERY_PORTAL, "POST", "/api/auth/login"),
  operation(CUSTOMER_AND_SELLER, "POST", "/api/auth/register"),
  operation(EVERY_PORTAL, "POST", "/api/auth/refresh"),
  operation(EVERY_PORTAL, "POST", "/api/auth/logout"),
];

/**
 * Uploaded images are public catalog content shared by every portal (a seller previews, an administrator reviews). GET only:
 * HEAD is refused on purpose, like every other non-page operation, because nothing in the application issues it.
 */
const MEDIA_OPERATIONS: readonly OperationRule[] = [operation(EVERY_PORTAL, "GET", "/media/:guid")];

function allowed(
  portal: Portal,
  rules: readonly OperationRule[],
  method: string,
  segments: readonly string[],
): boolean {
  return rules.some(
    (rule) =>
      rule.methods.includes(method) && servedBy(portal, rule.portals) && matches(rule.pattern, segments),
  );
}

/**
 * Whether the BFF may forward this operation. `segments` are the decoded catch-all segments after /api/bff/. The method
 * is the request method itself (never an override header); the match is exact and case sensitive. A path that is not
 * well formed (separators, encodings, dot segments, empty segments, the token endpoints) is never allowed.
 */
export function isBffOperationAllowed(portal: Portal, method: string, segments: readonly string[]): boolean {
  return isWellFormedApiPath(segments) && allowed(portal, BFF_OPERATIONS, method.toUpperCase(), segments);
}

export type RouteDecision =
  | { readonly kind: "allow"; readonly sessionRequired: boolean }
  | { readonly kind: "redirect"; readonly location: string }
  | { readonly kind: "deny" };

const DENY: RouteDecision = Object.freeze({ kind: "deny" });
const ALLOW: RouteDecision = Object.freeze({ kind: "allow", sessionRequired: false });

/** The landing page of a portal (the post-sign-in default). */
export function portalHome(portal: Portal): string {
  return portal === "seller" ? "/seller" : portal === "admin" ? "/admin" : "/account";
}

/**
 * Decides whether this portal serves a request, from its method and URL path alone. `deny` means a plain 404, decided
 * before any authentication redirect. The path must already be the request path (no query string); an ambiguous path
 * (empty segments, a trailing slash, anything outside the table) is denied rather than normalized.
 */
export function decideRoute(portal: Portal, method: string, pathname: string): RouteDecision {
  if (!pathname.startsWith("/")) return DENY;
  const verb = method.toUpperCase();
  const segments = pathname === "/" ? [] : pathname.slice(1).split("/");
  if (segments.some((segment) => segment === "")) return DENY;

  if (segments[0] === "api") {
    if (segments[1] === "bff") {
      return isBffOperationAllowed(portal, verb, segments.slice(2)) ? ALLOW : DENY;
    }
    return allowed(portal, SESSION_OPERATIONS, verb, segments) ? ALLOW : DENY;
  }
  if (segments[0] === "media") return allowed(portal, MEDIA_OPERATIONS, verb, segments) ? ALLOW : DENY;

  // Pages. Only reads are served: a POST to a page would be a Server Action, and this application has none.
  if (verb !== "GET" && verb !== "HEAD") return DENY;
  if (segments.length === 0 && (portal === "seller" || portal === "admin")) {
    return { kind: "redirect", location: portalHome(portal) };
  }
  const rule = PAGES.find((candidate) => matches(candidate.pattern, segments));
  if (!rule || !servedBy(portal, rule.portals)) return DENY;
  return rule.session ? { kind: "allow", sessionRequired: true } : ALLOW;
}
