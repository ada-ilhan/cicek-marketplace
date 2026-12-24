import "server-only";
import type { AuthSession } from "@cicek/api-client";
import { NextResponse, type NextRequest } from "next/server";
import type { z } from "zod";
import { isUserAdmitted } from "./portal-admission";
import { isSameOriginRequest } from "./security";
import { serverConfig, type Portal } from "./server-config";
import { expireLegacySessionCookies, setSessionCookies } from "./session";
import {
  bffProblem,
  isPortalFieldProblem,
  newCorrelationId,
  portalMisconfiguredProblem,
  portalPolicyMismatchProblem,
  revokeDeniedSession,
  unavailableProblem,
} from "./upstream";

type UpstreamResult = { data?: AuthSession; error?: unknown; response: Response };

/**
 * Shared flow for the login and register BFF routes: CSRF check → strict schema validation (same rules as the API, which
 * validates again; a field the schema does not name, `portal` included, is a 400) → API call carrying the portal of THIS
 * deployment → portal admission → tokens into HttpOnly cookies. Only the user is returned to JS.
 *
 * The portal is read from the validated server configuration and handed to `callApi` as a separate argument, never taken from
 * the request. The API admits an account to a portal before it issues credentials and answers a refused one exactly like a
 * wrong password (401 `auth.invalid_credentials`, passed through below). This module's own admission check is defense in
 * depth: if it refuses an identity the API just admitted, the two rules disagree. That is a deployment fault, not a wrong
 * password, so the answer is 503 `auth.portal_policy_mismatch`, no cookie is set or cleared (a session this portal already
 * holds stays as it was), and the session the API just created is revoked (the tokens never leave this function).
 * A 400 from the API about the `portal` field means the two deployments disagree about the contract: 503
 * `auth.portal_misconfigured`, nothing else changes.
 */
export async function handleCredentialsRequest<T>(
  request: NextRequest,
  schema: z.ZodType<T>,
  callApi: (body: T, portal: Portal, correlationId: string) => Promise<UpstreamResult>,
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
    result = await callApi(parsed.data, config.portal, correlationId);
  } catch {
    return unavailableProblem();
  }

  if (!result.response.ok || !result.data) {
    if (result.response.status === 400 && isPortalFieldProblem(result.error)) {
      return portalMisconfiguredProblem(correlationId);
    }
    // API problem details are already safe for clients; pass them through with the original status.
    return NextResponse.json(result.error ?? { title: "Request failed", status: result.response.status }, {
      status: result.response.status,
      headers: { "Content-Type": "application/problem+json", "Cache-Control": "no-store" },
    });
  }

  const session = result.data;
  if (!isUserAdmitted(config.portal, session.user)) {
    await revokeDeniedSession(session.refreshToken, request, correlationId);
    return portalPolicyMismatchProblem(correlationId);
  }

  const response = NextResponse.json({ user: session.user }, { headers: { "Cache-Control": "no-store" } });
  setSessionCookies(response, session, config);
  expireLegacySessionCookies(response, config);
  return response;
}
