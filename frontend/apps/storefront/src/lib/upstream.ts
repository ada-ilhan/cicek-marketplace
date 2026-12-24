import "server-only";
import { createApiClient, type AuthSession, type CurrentUser } from "@cicek/api-client";
import { NextResponse } from "next/server";
import { clientAddressHeaders } from "./client-address";
import { serverConfig } from "./server-config";
import { PORTAL_MISCONFIGURED, PORTAL_POLICY_MISMATCH, SESSION_REFRESH_SUPERSEDED } from "./session-contract";

/** Headers forwarded to the API: client address (for rate limiting) and a correlation id for tracing. */
export function upstreamHeaders(request: Request, correlationId: string): Record<string, string> {
  return { "X-Correlation-Id": correlationId, ...clientAddressHeaders(request.headers) };
}

export function newCorrelationId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

export function apiClient() {
  return createApiClient({ baseUrl: serverConfig().apiBaseUrl });
}

/** Problem Details response produced by the BFF itself (API problems are passed through unchanged). */
export function bffProblem(
  status: number,
  title: string,
  code: string,
  extra?: Record<string, unknown>,
): NextResponse {
  return NextResponse.json(
    { title, status, code, ...extra },
    { status, headers: { "Content-Type": "application/problem+json", "Cache-Control": "no-store" } },
  );
}

export function unavailableProblem(): NextResponse {
  return bffProblem(503, "The service is temporarily unavailable.", "service.unavailable");
}

/**
 * The API refused the `portal` this deployment sent (a 400 about that field). The BFF builds the value from validated
 * configuration, so this is a contract fault between the two deployments and never something the user did.
 */
export class PortalMisconfiguredError extends Error {
  constructor() {
    super("The API refused the portal value of this deployment.");
    this.name = "PortalMisconfiguredError";
  }
}

/** Whether an API problem body is a validation answer about the `portal` field (and so a BFF/API contract fault). */
export function isPortalFieldProblem(error: unknown): boolean {
  const errors =
    typeof error === "object" && error !== null ? (error as { errors?: unknown }).errors : undefined;
  return (
    typeof errors === "object" &&
    errors !== null &&
    Object.keys(errors).some((key) => key.toLowerCase() === "portal")
  );
}

/** 503: the portal value of this deployment was refused by the API. Logged for alerting (correlation id only, never a value). */
export function portalMisconfiguredProblem(correlationId: string): NextResponse {
  console.error(
    `Portal contract: the API refused this deployment's portal value (correlation ${correlationId}).`,
  );
  return bffProblem(503, "Sign-in is not configured correctly for this portal.", PORTAL_MISCONFIGURED);
}

/** 503: the API admitted an identity that this portal's own admission rule refuses (the two rules disagree). */
export function portalPolicyMismatchProblem(correlationId: string): NextResponse {
  console.error(
    `Portal admission: the API and this portal disagree about an identity (correlation ${correlationId}).`,
  );
  return bffProblem(503, "This portal cannot accept sign-in right now.", PORTAL_POLICY_MISMATCH);
}

/** Another request rotated the same token first: this one failed, but the session it belongs to lives on. */
export const REFRESH_SUPERSEDED = "superseded";

/** The BFF's answer for a superseded refresh. It leaves the cookies alone: the other request's are the current ones. */
export function refreshSupersededProblem(): NextResponse {
  return bffProblem(409, "Your session was just renewed. Please try again.", SESSION_REFRESH_SUPERSEDED);
}

/**
 * Exchanges a refresh token for a new session of this deployment's portal (taken from the validated configuration, never
 * from the request). Returns null only when the API says the token is unusable (so the session is over). Throws when no
 * answer about the token was obtained (network, rate limit, server error), because that must not sign the user out; a
 * 400 about the `portal` field throws `PortalMisconfiguredError` (a contract fault, not a signed-out answer).
 */
export async function refreshSession(
  refreshToken: string,
  request: Request,
  correlationId: string,
): Promise<AuthSession | typeof REFRESH_SUPERSEDED | null> {
  const { data, error, response } = await apiClient().POST("/api/v1/auth/refresh", {
    body: { refreshToken, portal: serverConfig().portal },
    headers: upstreamHeaders(request, correlationId),
  });
  if (response.ok && data) return data;
  if (response.status === 400 && isPortalFieldProblem(error)) throw new PortalMisconfiguredError();
  if (response.status === 400 || response.status === 401) return null;
  if (
    response.status === 409 &&
    (error as { code?: unknown } | undefined)?.code === "auth.refresh_superseded"
  ) {
    return REFRESH_SUPERSEDED;
  }
  throw new Error(`The refresh request failed with status ${response.status}.`);
}

/**
 * The user behind this access token if the API still accepts it, null if it does not (401, or 403 `auth.portal_forbidden`: a
 * credential of another portal is no session of this one, and is never a reason to revoke anything). The body comes from the
 * account store, so its roles are current, which lets the caller re-check portal admission without another request.
 * Throws when no answer was obtained.
 */
export async function accessTokenUser(
  accessToken: string,
  request: Request,
  correlationId: string,
): Promise<CurrentUser | null> {
  const { data, error, response } = await apiClient().GET("/api/v1/me", {
    headers: { ...upstreamHeaders(request, correlationId), Authorization: `Bearer ${accessToken}` },
  });
  if (response.ok && data) return data;
  if (response.status === 401) return null;
  if (response.status === 403 && (error as { code?: unknown } | undefined)?.code === "auth.portal_forbidden")
    return null;
  throw new Error(`The session check failed with status ${response.status}.`);
}

/**
 * How long the API may take to answer a revocation. Short on purpose: the browser holds its cross-tab session lock for the
 * whole request, so a hung API must not block renewals, sign-ins and sign-outs in the other tabs.
 */
const REVOCATION_TIMEOUT_MS = 5_000;
/** The same bound for each of the two attempts at ending a denied session (see `revokeDeniedSession`). */
const DENIED_REVOCATION_TIMEOUT_MS = 3_000;

/**
 * Whether the API confirmed that the token's session family is no longer usable. A positive allow-list: 2xx (revoked) and 400
 * (the value is not a well-formed token, so no session can exist for it). Everything else, a thrown error or a timeout
 * included, is unconfirmed. 401 is deliberately unconfirmed here, unlike for a refresh: the logout endpoint is anonymous and
 * never answers 401, so one can only come from a gateway or a wrong upstream.
 */
export async function revocationConfirmed(
  refreshToken: string,
  request: Request,
  options: { correlationId?: string; timeoutMs?: number } = {},
): Promise<boolean> {
  try {
    const { response } = await apiClient().POST("/api/v1/auth/logout", {
      body: { refreshToken },
      headers: upstreamHeaders(request, options.correlationId ?? newCorrelationId()),
      signal: AbortSignal.timeout(options.timeoutMs ?? REVOCATION_TIMEOUT_MS),
    });
    return response.ok || response.status === 400;
  } catch {
    return false;
  }
}

/**
 * Ends a session family that was created for an identity this portal does not admit (a denied login or a denied refresh).
 * Only the family of this one token is revoked. Revocation is idempotent, so a failed first attempt is tried once more (each
 * attempt is bounded, so the caller waits at most twice DENIED_REVOCATION_TIMEOUT_MS). If both fail, the refresh token exists
 * on the server until it expires; that is logged for alerting with the correlation id the API also received (never a token)
 * and is never reported to the client.
 *
 * Known limit: because this runs before the answer, a correct password for a refused account answers more slowly than a wrong
 * password does. The caller must already hold valid credentials to observe it; it is accepted and documented, and the
 * revocation is deliberately not deferred so that it cannot be lost.
 */
export async function revokeDeniedSession(
  refreshToken: string,
  request: Request,
  correlationId: string = newCorrelationId(),
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (
      await revocationConfirmed(refreshToken, request, {
        correlationId,
        timeoutMs: DENIED_REVOCATION_TIMEOUT_MS,
      })
    ) {
      return;
    }
  }
  console.error(
    `Portal admission: the session of a denied identity could not be revoked (correlation ${correlationId}).`,
  );
}
