import type { Portal } from "./server-config";

/**
 * Portal admission: which identities may hold a session in which portal. Pure and default-deny, like portal-policy.
 *
 * The roles come from the API's own answer (login, registration, refresh and /me bodies, read from the account store), never
 * from a token the browser could have altered. Role names are compared exactly (case-sensitive); the six names mirror the
 * backend's `Roles` constants.
 *
 * This is defense in depth, not a boundary: it decides which portal may hand a session to an identity. The API still authorizes
 * every request by permission and shop membership, and until the backend binds tokens to a portal a copied token is accepted
 * by the API regardless of this check.
 *
 * - customer and seller: ordinary identities (Customer, FloristOwner, FloristStaff) and none of the backoffice roles. Shop
 *   ownership is never consulted: any eligible identity may enter seller onboarding, and the API decides what a shop allows.
 * - admin: Administrator, or Support (whose permissions are read-only). Finance has no approved workflow and is admitted
 *   nowhere. A customer or florist without a backoffice role is refused.
 * - all (development on a loopback origin only, enforced by serverConfig): the full development workflow, no restriction.
 */
const ORDINARY_ROLES: ReadonlySet<string> = new Set(["Customer", "FloristOwner", "FloristStaff"]);
const BACKOFFICE_ROLES: ReadonlySet<string> = new Set(["Administrator", "Support", "Finance"]);
const ADMIN_PORTAL_ROLES: ReadonlySet<string> = new Set(["Administrator", "Support"]);

export function isAdmitted(portal: Portal, roles: readonly string[]): boolean {
  switch (portal) {
    case "all":
      return true;
    case "customer":
    case "seller":
      return (
        roles.some((role) => ORDINARY_ROLES.has(role)) && !roles.some((role) => BACKOFFICE_ROLES.has(role))
      );
    case "admin":
      return roles.some((role) => ADMIN_PORTAL_ROLES.has(role));
    default:
      return false;
  }
}

/**
 * Whether an API user object (a login, registration, refresh or /me answer) is admitted. An object without a readable list of
 * role names is never admitted, in any portal: an unreadable answer fails closed even where `isAdmitted` would let anything in.
 */
export function isUserAdmitted(portal: Portal, user: unknown): boolean {
  const roles = readRoles(user);
  return roles !== null && isAdmitted(portal, roles);
}

function readRoles(user: unknown): readonly string[] | null {
  const roles = typeof user === "object" && user !== null ? (user as { roles?: unknown }).roles : undefined;
  return Array.isArray(roles) && roles.every((role) => typeof role === "string") ? (roles as string[]) : null;
}
