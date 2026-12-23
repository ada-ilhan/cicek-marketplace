import { NextResponse, type NextRequest } from "next/server";
import { foreignRouteResponse } from "@/lib/portal-guard";
import { isSameOriginRequest } from "@/lib/security";
import { serverConfig } from "@/lib/server-config";
import { clearSessionCookies, readSessionTokens, setSessionCookies } from "@/lib/session";
import { SESSION_SIGNED_OUT } from "@/lib/session-contract";
import {
  accessTokenAccepted,
  bffProblem,
  newCorrelationId,
  REFRESH_SUPERSEDED,
  refreshSession,
  refreshSupersededProblem,
  unavailableProblem,
} from "@/lib/upstream";

/**
 * The only place a refresh token is exchanged. The browser calls it under its session lock (lib/session-coordinator).
 * If the access token it sends is still accepted, another tab or request already renewed the session and nothing is
 * rotated. The answer never contains a token; the new ones travel only in HttpOnly cookies.
 */
export async function POST(request: NextRequest) {
  const config = serverConfig();
  const foreign = foreignRouteResponse(request);
  if (foreign) return foreign;
  if (!isSameOriginRequest(request.method, request.headers, config.appOrigin)) {
    return bffProblem(403, "Cross-site request rejected.", "csrf.rejected");
  }

  const tokens = readSessionTokens(request.cookies, config.cookieSecure);
  if (!tokens.refreshToken) return signedOut(config.cookieSecure);

  const correlationId = newCorrelationId();
  try {
    if (tokens.accessToken && (await accessTokenAccepted(tokens.accessToken, request, correlationId))) {
      return noContent();
    }

    const outcome = await refreshSession(tokens.refreshToken, request, correlationId);
    if (outcome === REFRESH_SUPERSEDED) return refreshSupersededProblem();
    if (!outcome) return signedOut(config.cookieSecure);

    const response = noContent();
    setSessionCookies(response, outcome, config.cookieSecure);
    return response;
  } catch {
    // No answer about the token: keep the cookies so the session can be renewed later.
    return unavailableProblem();
  }
}

function noContent(): NextResponse {
  return new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}

function signedOut(secure: boolean): NextResponse {
  const response = bffProblem(401, "Your session has ended. Please sign in again.", SESSION_SIGNED_OUT);
  clearSessionCookies(response, secure);
  return response;
}
