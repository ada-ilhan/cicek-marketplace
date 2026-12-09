/** The session answers of the BFF, shared by its route handlers and the browser. No secrets, no server imports. */

/** A data request was refused because the access token is missing or no longer accepted. Nothing was executed. */
export const SESSION_REFRESH_REQUIRED = "session.refresh_required";

/** There is no usable session any more: sign in again. */
export const SESSION_SIGNED_OUT = "session.signed_out";

/** Another request renewed the session at the same moment; its cookies are the current ones. */
export const SESSION_REFRESH_SUPERSEDED = "session.refresh_superseded";

export const SESSION_REFRESH_PATH = "/api/auth/refresh";
