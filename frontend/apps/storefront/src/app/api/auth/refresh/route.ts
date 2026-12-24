import { NextResponse, type NextRequest } from "next/server";
import { isUserAdmitted } from "@/lib/portal-admission";
import { foreignRouteResponse } from "@/lib/portal-guard";
import { isSameOriginRequest } from "@/lib/security";
import { serverConfig } from "@/lib/server-config";
import { clearSessionCookies, readSessionTokens, setSessionCookies, type SessionScope } from "@/lib/session";
import { SESSION_SIGNED_OUT } from "@/lib/session-contract";
import {
  accessTokenUser,
  bffProblem,
  newCorrelationId,
  PortalMisconfiguredError,
  portalMisconfiguredProblem,
  portalPolicyMismatchProblem,
  REFRESH_SUPERSEDED,
  refreshSession,
  refreshSupersededProblem,
  revokeDeniedSession,
  unavailableProblem,
} from "@/lib/upstream";

/**
 * The only place a refresh token is exchanged. The browser calls it under its session lock (lib/session-coordinator).
 * If the access token it sends is still accepted, another tab or request already renewed the session and nothing is
 * rotated. The answer never contains a token; the new ones travel only in HttpOnly cookies.
 *
 * Portal admission is checked on every path that keeps a session alive, from roles the API just read from the account store: on
 * the shortcut (the /me answer) and on a rotation (the new session). On the shortcut, an identity this portal no longer admits
 * (a role was added since it signed in) loses the session: its family is revoked, only this portal's cookies are cleared, and
 * the answer is the ordinary signed-out one. A superseded rotation is not a session and never goes through admission.
 *
 * The API refuses to rotate a session of another portal (a wrong-portal or legacy token answers as an unusable token, so the
 * session is over) and re-checks eligibility itself, so a rotation this portal's own rule refuses is a disagreement between the
 * two rules: 503 `auth.portal_policy_mismatch`. By then the rotation has already consumed the browser's refresh token and the
 * undelivered successor is revoked, so the cookies of THIS portal are cleared (they can only lead to a replay answer); nothing
 * else is touched. A 400 about the `portal` field is a contract fault: 503 `auth.portal_misconfigured`, and because nothing was
 * consumed the cookies stay, so the session survives the fault.
 */
export async function POST(request: NextRequest) {
  const config = serverConfig();
  const foreign = foreignRouteResponse(request);
  if (foreign) return foreign;
  if (!isSameOriginRequest(request.method, request.headers, config.appOrigin)) {
    return bffProblem(403, "Cross-site request rejected.", "csrf.rejected");
  }

  const tokens = readSessionTokens(request.cookies, config);
  if (!tokens.refreshToken) return signedOut(config);

  const correlationId = newCorrelationId();
  try {
    if (tokens.accessToken) {
      const user = await accessTokenUser(tokens.accessToken, request, correlationId);
      if (user) {
        if (isUserAdmitted(config.portal, user)) return noContent();
        await revokeDeniedSession(tokens.refreshToken, request, correlationId);
        return signedOut(config);
      }
    }

    const outcome = await refreshSession(tokens.refreshToken, request, correlationId);
    if (outcome === REFRESH_SUPERSEDED) return refreshSupersededProblem();
    if (!outcome) return signedOut(config);

    if (!isUserAdmitted(config.portal, outcome.user)) {
      await revokeDeniedSession(outcome.refreshToken, request, correlationId);
      const mismatch = portalPolicyMismatchProblem(correlationId);
      clearSessionCookies(mismatch, config);
      return mismatch;
    }

    const response = noContent();
    setSessionCookies(response, outcome, config);
    return response;
  } catch (error) {
    // The API refused the portal value (a contract fault, nothing was consumed): keep the cookies.
    if (error instanceof PortalMisconfiguredError) return portalMisconfiguredProblem(correlationId);
    // No answer about the token: keep the cookies so the session can be renewed later.
    return unavailableProblem();
  }
}

function noContent(): NextResponse {
  return new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}

function signedOut(scope: SessionScope): NextResponse {
  const response = bffProblem(401, "Your session has ended. Please sign in again.", SESSION_SIGNED_OUT);
  clearSessionCookies(response, scope);
  return response;
}
