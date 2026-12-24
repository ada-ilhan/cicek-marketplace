import { NextResponse, type NextRequest } from "next/server";
import { isUserAdmitted } from "@/lib/portal-admission";
import { isBffOperationAllowed } from "@/lib/portal-policy";
import { isSameOriginRequest, toUpstreamApiPath } from "@/lib/security";
import { serverConfig } from "@/lib/server-config";
import { readSessionTokens } from "@/lib/session";
import { PORTAL_NOT_ADMITTED, SESSION_REFRESH_REQUIRED } from "@/lib/session-contract";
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
  const tokens = readSessionTokens(request.cookies, config);
  const body = request.method === "GET" ? undefined : await request.arrayBuffer();

  try {
    const upstream = await forward(request, upstreamPath, body, tokens.accessToken, correlationId);
    if (upstream.status === 401 && tokens.refreshToken) {
      return bffProblem(401, "The session needs to be renewed.", SESSION_REFRESH_REQUIRED);
    }

    let answerBody: BodyInit | null = upstream.status === 204 ? null : upstream.body;
    if (upstream.status === 403) {
      // The API says the credential belongs to another portal. The browser sees the one contract it already knows for "this
      // portal does not admit you" and nothing of the API's answer; no cookie changes and no retry follows. Every other 403
      // (a permission or ownership refusal) passes through unchanged.
      const text = await upstream.text();
      if (problemCode(text) === PORTAL_FORBIDDEN_BY_API) {
        return bffProblem(403, "This account cannot use this portal.", PORTAL_NOT_ADMITTED);
      }
      answerBody = text;
    }
    if (isCurrentUserRequest(request.method, path) && upstream.ok) {
      // The one answer that carries the identity's roles: re-check admission on it (fail closed on anything unreadable). This
      // never changes cookies; ending the session is the refresh route's job.
      const text = await upstream.text();
      if (!isUserAdmitted(config.portal, parseJson(text))) {
        return bffProblem(403, "This account cannot use this portal.", PORTAL_NOT_ADMITTED);
      }
      answerBody = text;
    }

    const response = new NextResponse(answerBody, {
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

function isCurrentUserRequest(method: string, path: string[]): boolean {
  return method === "GET" && path.length === 2 && path[0] === "v1" && path[1] === "me";
}

/** The API's code for a valid credential used on the wrong portal's endpoint (never forwarded as such). */
const PORTAL_FORBIDDEN_BY_API = "auth.portal_forbidden";

function problemCode(text: string): unknown {
  const body = parseJson(text);
  return typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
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
