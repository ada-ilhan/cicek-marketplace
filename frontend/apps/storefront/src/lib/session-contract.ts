/** The session answers of the BFF, shared by its route handlers and the browser. No secrets, no server imports. */

/** A data request was refused because the access token is missing or no longer accepted. Nothing was executed. */
export const SESSION_REFRESH_REQUIRED = "session.refresh_required";

/** There is no usable session any more: sign in again. */
export const SESSION_SIGNED_OUT = "session.signed_out";

/** Another request renewed the session at the same moment; its cookies are the current ones. */
export const SESSION_REFRESH_SUPERSEDED = "session.refresh_superseded";

/**
 * The browser was signed out (its cookies are cleared), but the API did not confirm that the server-side session was revoked.
 * Local sign-out and confirmed revocation are different things: this answer is the only one that says they differ.
 */
export const SESSION_LOGOUT_UNCONFIRMED = "session.logout_unconfirmed";

export const SESSION_REFRESH_PATH = "/api/auth/refresh";

/**
 * This portal does not admit the signed-in identity (for example an administrator account opened on the customer portal).
 * BFF-only code, like `csrf.rejected`: it is not part of the API's OpenAPI document. The session is not touched; no role or
 * account information is in the answer.
 */
export const PORTAL_NOT_ADMITTED = "portal.not_admitted";
