import { NextResponse, type NextRequest } from "next/server";
import { foreignRouteResponse } from "@/lib/portal-guard";
import { isSameOriginRequest } from "@/lib/security";
import { serverConfig } from "@/lib/server-config";
import { SESSION_LOGOUT_UNCONFIRMED } from "@/lib/session-contract";
import { clearSessionCookies, readSessionTokens } from "@/lib/session";
import { apiClient, bffProblem, newCorrelationId, upstreamHeaders } from "@/lib/upstream";

/**
 * How long the API may take to answer a revocation. Short on purpose: the browser holds its cross-tab session lock for the
 * whole request, so a hung API must not block renewals, sign-ins and sign-outs in the other tabs.
 */
const UPSTREAM_TIMEOUT_MS = 5_000;

/**
 * Signs this browser out and reports honestly whether the server-side session family was revoked.
 *
 * The cookies are cleared in every case that gets past the same-origin check, so the device is never left signed in. What the
 * answer says is separate: 204 means the API confirmed the revocation, 503 `session.logout_unconfirmed` means the device is
 * signed out but the revocation could not be confirmed (the session may stay valid on the server until it expires).
 */
export async function POST(request: NextRequest) {
  const config = serverConfig();
  const foreign = foreignRouteResponse(request);
  if (foreign) return foreign;
  if (!isSameOriginRequest(request.method, request.headers, config.appOrigin)) {
    return bffProblem(403, "Cross-site request rejected.", "csrf.rejected");
  }

  const { refreshToken } = readSessionTokens(request.cookies, config.cookieSecure);
  const confirmed = refreshToken === undefined || (await revocationConfirmed(refreshToken, request));

  const response = confirmed
    ? new NextResponse(null, { status: 204 })
    : bffProblem(
        503,
        "You were signed out on this device, but the server could not confirm that your session was ended.",
        SESSION_LOGOUT_UNCONFIRMED,
      );
  clearSessionCookies(response, config.cookieSecure);
  return response;
}

/**
 * Whether the API confirmed that the token's session family is no longer usable. A positive allow-list: 2xx (revoked) and 400
 * (the value is not a well-formed token, so no session can exist for it). Everything else, a thrown error or a timeout
 * included, is unconfirmed. 401 is deliberately unconfirmed here, unlike for a refresh: the logout endpoint is anonymous and
 * never answers 401, so one can only come from a gateway or a wrong upstream.
 */
async function revocationConfirmed(refreshToken: string, request: NextRequest): Promise<boolean> {
  try {
    const { response } = await apiClient().POST("/api/v1/auth/logout", {
      body: { refreshToken },
      headers: upstreamHeaders(request, newCorrelationId()),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    return response.ok || response.status === 400;
  } catch {
    return false;
  }
}
