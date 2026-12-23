import { NextResponse, type NextRequest } from "next/server";
import { foreignRouteResponse } from "@/lib/portal-guard";
import { isSameOriginRequest } from "@/lib/security";
import { serverConfig } from "@/lib/server-config";
import { SESSION_LOGOUT_UNCONFIRMED } from "@/lib/session-contract";
import { clearSessionCookies, expireLegacySessionCookies, readSessionTokens } from "@/lib/session";
import { bffProblem, revocationConfirmed } from "@/lib/upstream";

/**
 * Signs this browser out and reports honestly whether the server-side session family was revoked.
 *
 * Only this portal's session ends (its family and its cookies); other portals' sessions are independent, there is no global
 * sign-out. The cookies are cleared in every case that gets past the same-origin check, so the device is never left signed in. What the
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

  const { refreshToken } = readSessionTokens(request.cookies, config);
  const confirmed = refreshToken === undefined || (await revocationConfirmed(refreshToken, request));

  const response = confirmed
    ? new NextResponse(null, { status: 204 })
    : bffProblem(
        503,
        "You were signed out on this device, but the server could not confirm that your session was ended.",
        SESSION_LOGOUT_UNCONFIRMED,
      );
  clearSessionCookies(response, config);
  expireLegacySessionCookies(response, config);
  return response;
}
