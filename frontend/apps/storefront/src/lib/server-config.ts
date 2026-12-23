import "server-only";
import { z } from "zod";

/** Portals one deployment of this application can serve. "all" is the pre-separation, single-origin development mode. */
export const PORTALS = ["customer", "seller", "admin", "all"] as const;
export type Portal = (typeof PORTALS)[number];
export type SinglePortal = Exclude<Portal, "all">;

/** "production" is the default and the only environment without relaxations; "development" is an explicit opt-in. */
export const ENVIRONMENTS = ["production", "development"] as const;
export type CicekEnvironment = (typeof ENVIRONMENTS)[number];

const PORTAL_ORIGIN_VARIABLES = {
  customer: "CUSTOMER_PORTAL_ORIGIN",
  seller: "SELLER_PORTAL_ORIGIN",
  admin: "ADMIN_PORTAL_ORIGIN",
} as const satisfies Record<SinglePortal, string>;

export interface ServerConfig {
  readonly portal: Portal;
  readonly environment: CicekEnvironment;
  readonly apiBaseUrl: string;
  /** Origin of this instance (the CSRF reference); canonical `scheme://host[:port]`. */
  readonly appOrigin: string;
  readonly cookieSecure: boolean;
  readonly trustedProxyHops: number;
  /** Configured origins of the portals, for cross-portal navigation (portal-navigation.ts). Never derived from request headers. */
  readonly portalOrigins: Readonly<Partial<Record<SinglePortal, string>>>;
}

/** Thrown for an invalid configuration. The message names variables and rules only; it never contains a value. */
export class ServerConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      `Invalid storefront server configuration: ${problems.join("; ")}. See apps/storefront/.env.example.`,
    );
    this.name = "ServerConfigError";
  }
}

type Environment = Readonly<Record<string, string | undefined>>;

/** Returns the origin when `raw` is exactly a canonical http(s) origin, otherwise the rule it breaks. */
function checkOrigin(raw: string): { origin: string } | { rule: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { rule: "must be a valid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { rule: "scheme must be http or https" };
  if (url.username || url.password) return { rule: "must not contain credentials" };
  if (url.pathname !== "/" || url.search || url.hash)
    return { rule: "must not contain a path, query or fragment" };
  if (raw !== url.origin)
    return { rule: "must be a canonical origin (scheme://host[:port], lower case, no trailing slash)" };
  return { origin: url.origin };
}

const IPV4_LOOPBACK = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
// Only the names this project's local development uses; an arbitrary `*.localhost` is left to the resolver, so it is not trusted.
const LOOPBACK_NAMES = new Set(["localhost", "seller.localhost", "admin.localhost"]);

/**
 * True for the browser-facing hosts that never leave the machine: `localhost`, `seller.localhost`, `admin.localhost`,
 * 127.0.0.0/8 and `[::1]`. Decided on the parsed hostname of a canonical origin only; nothing is
 * resolved through DNS, and look-alikes (localhost.example.com, 127.0.0.1.example.com, 0.0.0.0) are not loopback.
 */
function isLoopbackOrigin(origin: string): boolean {
  const host = new URL(origin).hostname;
  return LOOPBACK_NAMES.has(host) || host === "[::1]" || IPV4_LOOPBACK.test(host);
}

/**
 * Validates a process environment into the server configuration. Pure (no globals, no request input), so every rule
 * is testable. Missing or contradictory settings fail closed; the default environment is production.
 */
export function parseServerConfig(env: Environment): ServerConfig {
  const problems: string[] = [];

  const rawPortal = env.PORTAL;
  const portal = PORTALS.find((p) => p === rawPortal);
  if (!portal) {
    problems.push(`PORTAL (required; one of ${PORTALS.join(", ")})`);
  }

  // An unset or empty value (a Compose `${VAR:-}` substitution) means production, the safe default.
  const rawEnvironment = env.CICEK_ENVIRONMENT || "production";
  const environment = ENVIRONMENTS.find((e) => e === rawEnvironment);
  if (!environment) {
    problems.push(`CICEK_ENVIRONMENT (one of ${ENVIRONMENTS.join(", ")}; default production)`);
  }
  const production = environment !== "development"; // an unknown value is treated as production for the checks below

  if (portal === "all" && environment !== "development") {
    problems.push("PORTAL=all is permitted only when CICEK_ENVIRONMENT=development");
  }

  const api = z.url({ protocol: /^https?$/ }).safeParse(env.API_BASE_URL);
  if (!api.success) problems.push("API_BASE_URL (required; must be a valid http or https URL)");

  const origin = (name: string, raw: string | undefined): string | undefined => {
    if (raw === undefined) return undefined;
    const checked = checkOrigin(raw);
    if ("rule" in checked) {
      problems.push(`${name} (${checked.rule})`);
      return undefined;
    }
    if (!checked.origin.startsWith("https://")) {
      if (production) {
        problems.push(`${name} (must use https unless CICEK_ENVIRONMENT=development)`);
        return undefined;
      }
      // Development never accepts an insecure browser-facing origin that other machines could reach.
      if (!isLoopbackOrigin(checked.origin)) {
        problems.push(
          `${name} (must use https unless it is a loopback host: localhost, seller.localhost, admin.localhost, 127.0.0.0/8, [::1])`,
        );
        return undefined;
      }
    }
    return checked.origin;
  };

  const appOrigin = origin("APP_ORIGIN", env.APP_ORIGIN);
  if (env.APP_ORIGIN === undefined) problems.push("APP_ORIGIN (required)");

  // "all" serves every portal (including administration) from one origin: it is a local development convenience only, so
  // the browser-facing origin must also be a loopback host, whatever the scheme. This is configuration hygiene, not
  // network protection: what can reach the port is a deployment concern (bind to loopback, no published port).
  if (portal === "all" && environment === "development" && appOrigin && !isLoopbackOrigin(appOrigin)) {
    problems.push(
      "PORTAL=all requires a loopback APP_ORIGIN (localhost, 127.0.0.0/8 or [::1]), even over https",
    );
  }

  const rawSecure = env.COOKIE_SECURE;
  if (rawSecure !== undefined && rawSecure !== "true" && rawSecure !== "false") {
    problems.push("COOKIE_SECURE (true or false)");
  }
  if (rawSecure === "false" && production) {
    problems.push("COOKIE_SECURE (false is permitted only when CICEK_ENVIRONMENT=development)");
  }
  if (rawSecure === "false" && !production && appOrigin && !isLoopbackOrigin(appOrigin)) {
    problems.push("COOKIE_SECURE (false is permitted only for a loopback APP_ORIGIN)");
  }

  const rawHops = env.TRUSTED_PROXY_HOPS;
  if (rawHops !== undefined && !/^[0-5]$/.test(rawHops))
    problems.push("TRUSTED_PROXY_HOPS (an integer from 0 to 5)");

  const portalOrigins: Partial<Record<SinglePortal, string>> = {};
  for (const name of Object.keys(PORTAL_ORIGIN_VARIABLES) as SinglePortal[]) {
    // Optional: unset or empty (a Compose `${VAR:-}` substitution) means "not configured", which trusts nothing.
    const configured = origin(PORTAL_ORIGIN_VARIABLES[name], env[PORTAL_ORIGIN_VARIABLES[name]] || undefined);
    if (configured) portalOrigins[name] = configured;
  }
  const configuredPortals = Object.keys(portalOrigins) as SinglePortal[];
  if (portal === "all" && configuredPortals.length > 0) {
    problems.push("portal origins (CUSTOMER/SELLER/ADMIN_PORTAL_ORIGIN) cannot be combined with PORTAL=all");
  }
  if (
    portal &&
    portal !== "all" &&
    appOrigin &&
    portalOrigins[portal] &&
    portalOrigins[portal] !== appOrigin
  ) {
    problems.push(`${PORTAL_ORIGIN_VARIABLES[portal]} (must equal APP_ORIGIN for PORTAL=${portal})`);
  }
  const distinct = new Set(configuredPortals.map((p) => portalOrigins[p]));
  if (distinct.size !== configuredPortals.length) {
    problems.push("portal origins (each portal needs its own origin)");
  }

  if (problems.length > 0 || !portal || !environment || !appOrigin || !api.success) {
    throw new ServerConfigError(problems);
  }

  return Object.freeze({
    portal,
    environment,
    apiBaseUrl: api.data.replace(/\/+$/, ""),
    appOrigin,
    // Production is always secure. Development follows the explicit setting, otherwise the scheme of the origin.
    cookieSecure: production ? true : rawSecure ? rawSecure === "true" : appOrigin.startsWith("https://"),
    trustedProxyHops: Number(rawHops ?? "0"),
    portalOrigins: Object.freeze(portalOrigins),
  });
}

let cached: ServerConfig | undefined;

/**
 * Validated, immutable server-only configuration, read once from the process environment (never from a request).
 * It is evaluated by instrumentation.ts (in production when the first request is prepared, not at process start) and
 * again on first use as defense in depth; a failure is not cached, so every call keeps failing until the environment
 * is valid.
 */
export function serverConfig(): ServerConfig {
  return (cached ??= parseServerConfig(process.env));
}
