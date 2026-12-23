import { NextResponse, type NextRequest } from "next/server";
import { isBffOperationAllowed } from "@/lib/portal-policy";
import { isSameOriginRequest, toUpstreamApiPath } from "@/lib/security";
import { serverConfig } from "@/lib/server-config";
import { readSessionTokens } from "@/lib/session";
import { SESSION_REFRESH_REQUIRED } from "@/lib/session-contract";
import { bffProblem, newCorrelationId, unavailableProblem, upstreamHeaders } from "@/lib/upstream";

type RouteContext = { params: Promise<{ path: string[] }> };

const FORWARDED_RESPONSE_HEADERS = ["content-type", "retry-after", "x-correlation-id"];

/**
 * Backend-for-frontend proxy: the browser calls /api/bff/v1/..., this handler attaches the access token
 * from the HttpOnly cookie and forwards to the API. It never exchanges the refresh token and never changes cookies:
 * when the API refuses the request for lack of a current access token, the browser is told to renew the session
 * (once, under its lock) and send the request again. A refusal happens before anything is executed.
 */
async function proxy(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const config = serverConfig();
  const { path } = await context.params;
  // The portal allow-list (method and path) comes first: a denied request never reaches the CSRF check, the cookies, a
  // refresh or the API, and is indistinguishable from an unknown path.
  const upstreamPath = isBffOperationAllowed(config.portal, request.method, path)
    ? toUpstreamApiPath(path)
    : null;
  if (!upstreamPath) {
    return bffProblem(404, "Not found", "bff.unknown_path");
  }

  if (!isSameOriginRequest(request.method, request.headers, config.appOrigin)) {
    return bffProblem(403, "Cross-site request rejected.", "csrf.rejected");
  }

  const correlationId = newCorrelationId();
  const tokens = readSessionTokens(request.cookies, config.cookieSecure);
  const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();

  try {
    const upstream = await forward(request, upstreamPath, body, tokens.accessToken, correlationId);
    if (upstream.status === 401 && tokens.refreshToken) {
      return bffProblem(401, "The session needs to be renewed.", SESSION_REFRESH_REQUIRED);
    }

    const response = new NextResponse(upstream.status === 204 ? null : upstream.body, {
      status: upstream.status,
    });
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) response.headers.set(name, value);
    }
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch {
    return unavailableProblem();
  }
}
function forward(
  request: NextRequest,
  path: string,
  body: ArrayBuffer | undefined,
  accessToken: string | undefined,
  correlationId: string,
): Promise<Response> {
  const url = new URL(path, serverConfig().apiBaseUrl);
  url.search = request.nextUrl.search;
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...upstreamHeaders(request, correlationId),
  };
  const contentType = request.headers.get("content-type");
  if (contentType) headers["Content-Type"] = contentType;
  const idempotencyKey = request.headers.get("idempotency-key");
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

  return fetch(url, { method: request.method, headers, body, cache: "no-store", redirect: "manual" });
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE };
