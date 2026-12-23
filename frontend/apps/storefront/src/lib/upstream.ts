import "server-only";
import { createApiClient, type AuthSession, type CurrentUser } from "@cicek/api-client";
import { NextResponse } from "next/server";
import { clientAddressHeaders } from "./client-address";
import { serverConfig } from "./server-config";
import { SESSION_REFRESH_SUPERSEDED } from "./session-contract";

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

/** Another request rotated the same token first: this one failed, but the session it belongs to lives on. */
export const REFRESH_SUPERSEDED = "superseded";

/** The BFF's answer for a superseded refresh. It leaves the cookies alone: the other request's are the current ones. */
export function refreshSupersededProblem(): NextResponse {
  return bffProblem(409, "Your session was just renewed. Please try again.", SESSION_REFRESH_SUPERSEDED);
}

/**
 * Exchanges a refresh token for a new session. Returns null only when the API says the token is unusable (so the
 * session is over). Throws when no answer about the token was obtained (network, rate limit, server error), because
 * that must not sign the user out.
 */
export async function refreshSession(
  refreshToken: string,
  request: Request,
  correlationId: string,
): Promise<AuthSession | typeof REFRESH_SUPERSEDED | null> {
  const { data, error, response } = await apiClient().POST("/api/v1/auth/refresh", {
    body: { refreshToken },
    headers: upstreamHeaders(request, correlationId),
  });
  if (response.ok && data) return data;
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
 * The user behind this access token if the API still accepts it, null if it does not (401). The body comes from the account
 * store, so its roles are current, which lets the caller re-check portal admission without another request.
 * Throws when no answer was obtained.
 */
export async function accessTokenUser(
  accessToken: string,
  request: Request,
  correlationId: string,
): Promise<CurrentUser | null> {
  const { data, response } = await apiClient().GET("/api/v1/me", {
    headers: { ...upstreamHeaders(request, correlationId), Authorization: `Bearer ${accessToken}` },
  });
  if (response.ok && data) return data;
  if (response.status === 401) return null;
  throw new Error(`The session check failed with status ${response.status}.`);
}

/**
 * How long the API may take to answer a revocation. Short on purpose: the browser holds its cross-tab session lock for the
 * whole request, so a hung API must not block renewals, sign-ins and sign-outs in the other tabs.
 */
const REVOCATION_TIMEOUT_MS = 5_000;

/**
 * Whether the API confirmed that the token's session family is no longer usable. A positive allow-list: 2xx (revoked) and 400
 * (the value is not a well-formed token, so no session can exist for it). Everything else, a thrown error or a timeout
 * included, is unconfirmed. 401 is deliberately unconfirmed here, unlike for a refresh: the logout endpoint is anonymous and
 * never answers 401, so one can only come from a gateway or a wrong upstream.
 */
export async function revocationConfirmed(refreshToken: string, request: Request): Promise<boolean> {
  try {
    const { response } = await apiClient().POST("/api/v1/auth/logout", {
      body: { refreshToken },
      headers: upstreamHeaders(request, newCorrelationId()),
      signal: AbortSignal.timeout(REVOCATION_TIMEOUT_MS),
    });
    return response.ok || response.status === 400;
  } catch {
    return false;
  }
}

/**
 * Ends a session family that was created for an identity this portal does not admit (a denied login or a denied refresh).
 * Only the family of this one token is revoked. Revocation is idempotent, so a failed first attempt is tried once more; if it
 * still fails the refresh token exists on the server until it expires, which is logged for alerting (family-less: only a
 * correlation id, never a token) and never reported to the client. The token is dropped by the caller afterwards.
 */
export async function revokeDeniedSession(refreshToken: string, request: Request): Promise<boolean> {
  const correlationId = newCorrelationId();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await revocationConfirmed(refreshToken, request)) return true;
  }
  console.error(
    `Portal admission: the session of a denied identity could not be revoked (correlation ${correlationId}).`,
  );
  return false;
}
