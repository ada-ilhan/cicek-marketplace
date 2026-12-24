import { NextResponse, type NextRequest } from "next/server";
import { notFoundResponse } from "@/lib/portal-guard";
import { decideRoute } from "@/lib/portal-policy";
import { robotsHeader } from "@/lib/robots";
import { serverConfig } from "@/lib/server-config";
import { cookieNames } from "@/lib/session";

/**
 * Portal boundary and route guard (Next.js 16 "proxy", formerly middleware). It runs for every request except Next.js's own
 * `/_next/` resources, so a route is served only when the central policy lists it for this deployment's portal
 * (`serverConfig().portal`, never the Host header or anything the client sends). A foreign or unlisted route is a 404
 * before any authentication redirect; a listed private page without a session cookie redirects to the login page (UX only:
 * the API authorizes every request). Route handlers repeat the check themselves, so this is not the only barrier.
 *
 * Every response of the seller and administrator portals also carries `X-Robots-Tag: noindex, nofollow` (defence in depth next
 * to the page metadata; a crawler signal, not an access control). The storefront's public pages carry no such header.
 */
export function proxy(request: NextRequest) {
  const server = serverConfig();
  return withRobots(route(request, server), robotsHeader(server.portal));
}

function route(request: NextRequest, server: ReturnType<typeof serverConfig>): NextResponse {
  const decision = decideRoute(server.portal, request.method, request.nextUrl.pathname);

  if (decision.kind === "deny") return notFoundResponse();
  // Redirect targets are built on the configured origin, never on the request's Host.
  if (decision.kind === "redirect")
    return NextResponse.redirect(new URL(decision.location, server.appOrigin));
  if (!decision.sessionRequired) return NextResponse.next();

  // Only the cookie name this deployment and portal set: a plain-named cookie must not satisfy a secure (__Host-) deployment, and another portal's or a legacy cookie satisfies nothing.
  if (request.cookies.has(cookieNames(server).refresh)) return NextResponse.next();

  const login = new URL("/login", server.appOrigin);
  login.searchParams.set("next", `${request.nextUrl.pathname}${request.nextUrl.search}`);
  return NextResponse.redirect(login);
}

/** One place for the header, so no branch of `route` can forget it. Sets a response header only (never touches Cache-Control). */
function withRobots(response: NextResponse, value: string | null): NextResponse {
  if (value) response.headers.set("X-Robots-Tag", value);
  return response;
}

export const config = {
  // Everything but Next.js's own resources (static chunks, image optimization, development tooling).
  matcher: ["/((?!_next/).*)"],
};
