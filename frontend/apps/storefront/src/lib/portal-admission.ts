import type { Portal } from "./server-config";

/**
 * Portal admission: which identities may hold a session in which portal. Pure and default-deny, like portal-policy.
 *
 * The roles come from the API's own answer (login, registration, refresh and /me bodies, read from the account store), never
 * from a token the browser could have altered. Role names are compared exactly (case-sensitive); the six names mirror the
 * backend's `Roles` constants.
 *
 * This is defense in depth and it must agree with the backend's own rule (`PortalAdmission`), which decides before a credential
 * is issued and binds the credential to the portal. Both are executed against the same hand-written matrix
 * (contracts/portal-admission.fixture.json), so a disagreement fails a test instead of reaching a user. At run time a
 * disagreement is a deployment fault, answered as 503 `auth.portal_policy_mismatch`, never as a wrong password.
 *
 * - customer and seller: ordinary identities (Customer, FloristOwner, FloristStaff) and none of the backoffice roles. Shop
 *   ownership is never consulted: any eligible identity may enter seller onboarding, and the API decides what a shop allows.
 * - admin: Administrator, or Support (whose permissions are read-only), whatever other roles the account holds. Finance alone
 *   has no approved workflow and is admitted nowhere. A customer or florist without a backoffice role is refused.
 */
const ORDINARY_ROLES: ReadonlySet<string> = new Set(["Customer", "FloristOwner", "FloristStaff"]);
const BACKOFFICE_ROLES: ReadonlySet<string> = new Set(["Administrator", "Support", "Finance"]);
const ADMIN_PORTAL_ROLES: ReadonlySet<string> = new Set(["Administrator", "Support"]);

export function isAdmitted(portal: Portal, roles: readonly string[]): boolean {
  switch (portal) {
    case "customer":
    case "seller":
      return (
        roles.some((role) => ORDINARY_ROLES.has(role)) && !roles.some((role) => BACKOFFICE_ROLES.has(role))
      );
    case "admin":
      return roles.some((role) => ADMIN_PORTAL_ROLES.has(role));
    default:
      return false; // an unknown portal admits nobody
  }
}

/**
 * Whether an API user object (a login, registration, refresh or /me answer) is admitted. An object without a readable list of
 * role names is never admitted, in any portal: an unreadable answer fails closed.
 */
export function isUserAdmitted(portal: Portal, user: unknown): boolean {
  const roles = readRoles(user);
  return roles !== null && isAdmitted(portal, roles);
}

function readRoles(user: unknown): readonly string[] | null {
  const roles = typeof user === "object" && user !== null ? (user as { roles?: unknown }).roles : undefined;
  return Array.isArray(roles) && roles.every((role) => typeof role === "string") ? (roles as string[]) : null;
}
