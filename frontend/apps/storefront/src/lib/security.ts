/**
 * Pure request-security helpers used by the BFF route handlers (unit tested; no Next.js imports).
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF defence for cookie-authenticated BFF routes: state-changing requests must originate from this
 * app. Combined with SameSite=Lax cookies this blocks cross-site form posts and fetches.
 */
export function isSameOriginRequest(method: string, headers: Headers, appOrigin: string): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return true;
  const origin = headers.get("origin");
  if (origin) return origin === appOrigin;
  return headers.get("sec-fetch-site") === "same-origin";
}

const SEGMENT = /^[A-Za-z0-9._~-]+$/;

/** A canonical GUID in either letter case (the form every id in the API and the media route uses). */
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One plain path segment: unreserved characters only, and never a dot segment. */
export function isPlainPathSegment(segment: string): boolean {
  return segment !== "." && segment !== ".." && SEGMENT.test(segment);
}

/**
 * Validates the catch-all path forwarded by the BFF proxy. Only versioned API resources are reachable;
 * traversal segments and the token endpoints (handled by dedicated routes) are rejected.
 */
export function toUpstreamApiPath(segments: readonly string[]): string | null {
  return isWellFormedApiPath(segments) ? `/api/${segments.join("/")}` : null;
}

/**
 * The one shape check for a BFF path (shared by the upstream-path builder and the portal allow-list): at least two
 * segments, the first "v1", every segment plain unreserved characters (so no separators, encodings, backslashes,
 * control characters or empty segments), no dot segments and not the token endpoints.
 */
export function isWellFormedApiPath(segments: readonly string[]): boolean {
  if (segments.length < 2 || segments[0] !== "v1") return false;
  if (!segments.every(isPlainPathSegment)) return false;
  return segments[1] !== "auth";
}

// Control characters (URL parsers silently drop tabs and line breaks) and backslashes (treated as "/").
const AMBIGUOUS_CHARACTERS = /[\p{Cc}\\]/u;
// Percent-encoded separators and control characters have no place in an application path.
const AMBIGUOUS_ENCODED_PATH = /%(?:2f|5c|7f|[01][0-9a-f])/i;
// Only used to see how a URL parser resolves a candidate; ".invalid" can never be a real origin.
const PARSE_BASE = "https://redirect-check.invalid";

/**
 * The destination to use after signing in. Only a path inside this application is accepted: the candidate is parsed
 * the way a browser parses it and must stay on the same origin; the normalised result (what was checked is what is
 * returned) must not start with "//". Anything else yields the fallback.
 */
export function safeRedirectPath(candidate: string | null | undefined, fallback = "/account"): string {
  if (!candidate || !candidate.startsWith("/") || AMBIGUOUS_CHARACTERS.test(candidate)) return fallback;

  let url: URL;
  try {
    url = new URL(candidate, PARSE_BASE);
  } catch {
    return fallback;
  }

  if (
    url.origin !== PARSE_BASE ||
    url.pathname.startsWith("//") ||
    AMBIGUOUS_ENCODED_PATH.test(url.pathname)
  ) {
    return fallback;
  }
  return `${url.pathname}${url.search}${url.hash}`;
}
