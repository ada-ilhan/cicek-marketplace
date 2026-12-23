import "server-only";
import type { AuthSession } from "@cicek/api-client";
import type { NextResponse } from "next/server";
import type { ServerConfig } from "./server-config";

/**
 * Every session helper takes the validated server configuration, so the portal and the cookie mode always travel together
 * and no caller can pick a portal from a request value or forget it.
 */
export type SessionScope = Pick<ServerConfig, "portal" | "cookieSecure">;

/**
 * Cookie names, one pair per portal: `cicek_<portal>_at` / `cicek_<portal>_rt`, with the `__Host-` prefix (secure only), which
 * pins a cookie to this exact origin and path "/". Cookies ignore ports, so on one host (local development) the portal in the
 * name is what keeps two portals' sessions apart; on separate production hosts the browser already isolates them.
 * The names of the shared, pre-portal cookies are never read (see `expireLegacySessionCookies`).
 */
export function cookieNames(scope: SessionScope) {
  const prefix = scope.cookieSecure ? "__Host-" : "";
  return {
    access: `${prefix}cicek_${scope.portal}_at`,
    refresh: `${prefix}cicek_${scope.portal}_rt`,
  } as const;
}

/** The pre-portal names: one shared pair for the whole application, in both cookie modes. */
const LEGACY_COOKIES = [
  { name: "cicek_at", host: false },
  { name: "cicek_rt", host: false },
  { name: "__Host-cicek_at", host: true },
  { name: "__Host-cicek_rt", host: true },
] as const;

interface CookieReader {
  get(name: string): { value: string } | undefined;
}

export interface SessionTokens {
  accessToken: string | undefined;
  refreshToken: string | undefined;
}

/** Reads only this portal's cookies; a cookie of another portal or a legacy cookie is never looked at. */
export function readSessionTokens(cookies: CookieReader, scope: SessionScope): SessionTokens {
  const names = cookieNames(scope);
  return { accessToken: cookies.get(names.access)?.value, refreshToken: cookies.get(names.refresh)?.value };
}

/**
 * Stores the API tokens in HttpOnly cookies so client-side JavaScript can never read them.
 * The access cookie expires with the token, which makes the BFF refresh proactively.
 */
export function setSessionCookies(response: NextResponse, session: AuthSession, scope: SessionScope): void {
  const names = cookieNames(scope);
  const base = { httpOnly: true, secure: scope.cookieSecure, sameSite: "lax" as const, path: "/" };
  response.cookies.set(names.access, session.accessToken, {
    ...base,
    expires: new Date(session.accessTokenExpiresAt),
  });
  response.cookies.set(names.refresh, session.refreshToken, {
    ...base,
    expires: new Date(session.refreshTokenExpiresAt),
  });
}

/** Clears this portal's pair and nothing else. */
export function clearSessionCookies(response: NextResponse, scope: SessionScope): void {
  const names = cookieNames(scope);
  const base = { httpOnly: true, secure: scope.cookieSecure, sameSite: "lax" as const, path: "/", maxAge: 0 };
  response.cookies.set(names.access, "", base);
  response.cookies.set(names.refresh, "", base);
}

/**
 * Expires the shared cookies from before portal separation. They are never read, so a browser that still holds them is
 * simply signed out of every portal and signs in again; this only removes the dead cookies. It is called on successful
 * sign-in and on sign-out, never on a denial or an error (a Set-Cookie there would be a signal an outsider could see).
 * The server-side sessions behind them are not revoked here: they end at their own expiry.
 */
export function expireLegacySessionCookies(response: NextResponse, scope: SessionScope): void {
  for (const { name, host } of LEGACY_COOKIES) {
    response.cookies.set(name, "", {
      httpOnly: true,
      // A __Host- cookie can only be written (and so expired) with Secure.
      secure: host || scope.cookieSecure,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });
  }
}
