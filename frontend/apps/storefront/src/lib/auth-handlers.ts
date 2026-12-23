import "server-only";
import type { AuthSession } from "@cicek/api-client";
import { NextResponse, type NextRequest } from "next/server";
import type { z } from "zod";
import { isUserAdmitted } from "./portal-admission";
import { isSameOriginRequest } from "./security";
import { serverConfig } from "./server-config";
import { expireLegacySessionCookies, setSessionCookies } from "./session";
import { bffProblem, newCorrelationId, revokeDeniedSession, unavailableProblem } from "./upstream";

type UpstreamResult = { data?: AuthSession; error?: unknown; response: Response };

/**
 * The answer for an identity this portal does not admit. It repeats the API's "wrong email or password" problem (same status,
 * title, detail and code; the same content type and cache header), so the body tells a caller who authenticated correctly
 * nothing about the account, its roles or the portal policy. Not identical byte for byte: the trace id is the BFF's, and the
 * answer lacks headers the API may add (for example a retry hint). Response time also differs (see `revokeDeniedSession`). No cookie is set and none is cleared: an existing session of this portal stays as it was.
 */
function admissionDeniedProblem(correlationId: string): NextResponse {
  return NextResponse.json(
    {
      type: "https://tools.ietf.org/html/rfc9110#section-15.5.2",
      title: "Unauthorized",
      status: 401,
      detail: "The email or password is incorrect, or the account is temporarily locked.",
      code: "auth.invalid_credentials",
      traceId: correlationId,
    },
    { status: 401, headers: { "Content-Type": "application/problem+json", "Cache-Control": "no-store" } },
  );
}

/**
 * Shared flow for the login and register BFF routes: CSRF check → schema validation (same rules as the
 * API, which validates again) → API call → portal admission → tokens into HttpOnly cookies. Only the user is returned to JS.
 *
 * Admission is decided from the roles in the API's answer, after the API created the session: the API cannot yet refuse a
 * portal itself. A denied identity therefore gets no cookie, and the session family the API just created for it is revoked
 * (the tokens never leave this function). Registration goes through the same path, so it is not a way around admission.
 */
export async function handleCredentialsRequest<T>(
  request: NextRequest,
  schema: z.ZodType<T>,
  callApi: (body: T, correlationId: string) => Promise<UpstreamResult>,
): Promise<NextResponse> {
  const config = serverConfig();
  if (!isSameOriginRequest(request.method, request.headers, config.appOrigin)) {
    return bffProblem(403, "Cross-site request rejected.", "csrf.rejected");
  }

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const errors: Record<string, string[]> = {};
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0] ?? "request");
      (errors[field] ??= []).push(issue.message);
    }
    return bffProblem(400, "Invalid request", "request.invalid", { errors });
  }

  const correlationId = newCorrelationId();
  let result: UpstreamResult;
  try {
    result = await callApi(parsed.data, correlationId);
  } catch {
    return unavailableProblem();
  }

  if (!result.response.ok || !result.data) {
    // API problem details are already safe for clients; pass them through with the original status.
    return NextResponse.json(result.error ?? { title: "Request failed", status: result.response.status }, {
      status: result.response.status,
      headers: { "Content-Type": "application/problem+json", "Cache-Control": "no-store" },
    });
  }

  const session = result.data;
  if (!isUserAdmitted(config.portal, session.user)) {
    await revokeDeniedSession(session.refreshToken, request, correlationId);
    return admissionDeniedProblem(correlationId);
  }

  const response = NextResponse.json({ user: session.user }, { headers: { "Cache-Control": "no-store" } });
  setSessionCookies(response, session, config);
  expireLegacySessionCookies(response, config);
  return response;
}
