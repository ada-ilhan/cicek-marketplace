import "server-only";
import { createApiClient, type AuthSession } from "@cicek/api-client";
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

/** Whether the API still accepts this access token. Throws when no answer was obtained. */
export async function accessTokenAccepted(
  accessToken: string,
  request: Request,
  correlationId: string,
): Promise<boolean> {
  const { response } = await apiClient().GET("/api/v1/me", {
    headers: { ...upstreamHeaders(request, correlationId), Authorization: `Bearer ${accessToken}` },
  });
  if (response.ok) return true;
  if (response.status === 401) return false;
  throw new Error(`The session check failed with status ${response.status}.`);
}
