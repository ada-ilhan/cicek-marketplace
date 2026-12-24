// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The three portals are sibling origins of one site (localhost, seller.localhost, admin.localhost), so `Sec-Fetch-Site:
 * same-site` is true between them. The BFF therefore compares the Origin header to its own configured origin exactly; a request
 * from another portal's page, another port or a look-alike origin must be refused before anything else happens.
 */
const OWN = "http://localhost:3100";
let upstreamCalls = 0;

async function load() {
  vi.resetModules();
  vi.stubEnv("API_BASE_URL", "http://api.invalid");
  vi.stubEnv("APP_ORIGIN", OWN);
  vi.stubEnv("PORTAL", "customer");
  vi.stubEnv("CICEK_ENVIRONMENT", "development");
  vi.stubEnv("COOKIE_SECURE", "false");
  return {
    login: (await import("@/app/api/auth/login/route")).POST,
    register: (await import("@/app/api/auth/register/route")).POST,
    refresh: (await import("@/app/api/auth/refresh/route")).POST,
    logout: (await import("@/app/api/auth/logout/route")).POST,
    bff: await import("@/app/api/bff/[...path]/route"),
  };
}

beforeEach(() => {
  upstreamCalls = 0;
  vi.stubGlobal("fetch", async () => {
    upstreamCalls += 1;
    return Response.json({}, { status: 500 });
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const FOREIGN: [string, Record<string, string>][] = [
  ["the seller portal", { origin: "http://seller.localhost:3101", "sec-fetch-site": "same-site" }],
  ["the administrator portal", { origin: "http://admin.localhost:3102", "sec-fetch-site": "same-site" }],
  [
    "the second customer instance's own port",
    { origin: "http://localhost:3103", "sec-fetch-site": "same-site" },
  ],
  ["a trailing slash", { origin: `${OWN}/` }],
  ["another scheme", { origin: "https://localhost:3100" }],
  ["another host spelling", { origin: "http://127.0.0.1:3100" }],
  ["a null origin", { origin: "null" }],
  ["no origin, same-site fetch metadata", { "sec-fetch-site": "same-site" }],
  ["no origin, cross-site fetch metadata", { "sec-fetch-site": "cross-site" }],
  ["no origin and no fetch metadata", {}],
];

function request(path: string, headers: Record<string, string>, body?: unknown) {
  return new NextRequest(`${OWN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: "cicek_customer_at=a; cicek_customer_rt=r",
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("exact-origin CSRF protection between sibling portals", () => {
  it.each(FOREIGN)(
    "refuses a mutating request coming from %s, before the API is called",
    async (_name, headers) => {
      const { login, register, refresh, logout, bff } = await load();
      const credentials = { email: "someone@example.test", password: "Password-12345" };

      const answers = [
        await login(request("/api/auth/login", headers, credentials)),
        await register(request("/api/auth/register", headers, credentials)),
        await refresh(request("/api/auth/refresh", headers)),
        await logout(request("/api/auth/logout", headers)),
        await bff.POST(request("/api/bff/v1/checkout", headers, {}), {
          params: Promise.resolve({ path: ["v1", "checkout"] }),
        }),
      ];

      for (const answer of answers) {
        expect(answer.status).toBe(403);
        expect(await answer.json()).toMatchObject({ code: "csrf.rejected" });
        expect(answer.headers.getSetCookie()).toEqual([]);
      }
      expect(upstreamCalls).toBe(0);
    },
  );

  it("accepts the one configured origin: the request goes on to its work", async () => {
    const { logout } = await load();

    const answer = await logout(request("/api/auth/logout", { origin: OWN }));

    expect(answer.status).not.toBe(403); // the fake API fails the revocation (503 unconfirmed), which proves it was reached
    expect(upstreamCalls).toBe(1);
  });
});
