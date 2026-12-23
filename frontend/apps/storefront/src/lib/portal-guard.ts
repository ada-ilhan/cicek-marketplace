import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { decideRoute } from "@/lib/portal-policy";
import { serverConfig } from "@/lib/server-config";

/** The answer for every route this portal does not serve: identical for foreign and unknown routes, never cacheable. */
export function notFoundResponse(): NextResponse {
  return new NextResponse("Not Found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * The second barrier for route handlers (the first is proxy.ts): null when this deployment's portal serves the request,
 * otherwise the 404 to return before anything else happens. Checked against `serverConfig().portal` only.
 */
export function foreignRouteResponse(request: NextRequest): NextResponse | null {
  const decision = decideRoute(serverConfig().portal, request.method, request.nextUrl.pathname);
  return decision.kind === "allow" ? null : notFoundResponse();
}
