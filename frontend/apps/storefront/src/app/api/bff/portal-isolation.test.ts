// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Portal = "customer" | "seller" | "admin";
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

const SHOP = "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69";
const PRODUCT = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const ORIGIN = "http://localhost:3000";

let upstream: { method: string; url: string; authorization: string | null }[] = [];
let upstreamStatus = 200;

async function fakeApi(target: Request | URL | string, init?: RequestInit): Promise<Response> {
  const request = target instanceof Request ? target : new Request(target, init);
  upstream.push({
    method: request.method,
    url: request.url,
    authorization: request.headers.get("authorization"),
  });
  // /v1/me carries the identity's roles, which the BFF re-checks against the portal: answer with one this portal admits.
  if (new URL(request.url).pathname === "/api/v1/me" && upstreamStatus === 200) {
    return Response.json({
      id: "u",
      email: "u@example.test",
      roles: [activePortal === "admin" ? "Administrator" : "Customer"],
      permissions: [],
    });
  }
  return Response.json({ ok: true }, { status: upstreamStatus });
}

// The portal under test: session cookies are named per portal (cicek_<portal>_at/_rt), so the fixtures below write the generic
// names cicek_at / cicek_rt and `call` renames them for the active portal.
let activePortal: Portal = "customer";

async function handlersFor(portal: Portal) {
  activePortal = portal;
  vi.resetModules(); // serverConfig() caches its first result
  vi.stubEnv("API_BASE_URL", "http://api.invalid");
  vi.stubEnv("APP_ORIGIN", ORIGIN);
  vi.stubEnv("PORTAL", portal);
  vi.stubEnv("CICEK_ENVIRONMENT", "development");
  vi.stubEnv("COOKIE_SECURE", "false");
  return import("@/app/api/bff/[...path]/route");
}

type Handlers = Awaited<ReturnType<typeof handlersFor>>;

function call(
  handlers: Handlers,
  method: Method,
  segments: string[],
  init: { cookie?: string; headers?: Record<string, string>; search?: string } = {},
) {
  const headers = new Headers({ origin: ORIGIN, ...init.headers });
  if (init.cookie) headers.set("cookie", init.cookie.replace(/cicek_(at|rt)\b/g, `cicek_${activePortal}_$1`));
  const request = new NextRequest(`${ORIGIN}/api/bff/${segments.join("/")}${init.search ?? ""}`, {
    method,
    headers,
  });
  return handlers[method](request, { params: Promise.resolve({ path: segments }) });
}

beforeEach(() => {
  upstream = [];
  upstreamStatus = 200;
  vi.stubGlobal("fetch", fakeApi);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const SESSION = "cicek_at=expired; cicek_rt=current";

describe("BFF portal isolation", () => {
  // [portal, method, path] that the portal must NOT forward although the API would, for a suitable account, answer it.
  const denied: [Portal, Method, string[]][] = [
    ["customer", "GET", ["v1", "admin", "overview"]],
    ["customer", "GET", ["v1", "admin", "users"]],
    ["customer", "POST", ["v1", "admin", "shops", SHOP, "approve"]],
    ["customer", "GET", ["v1", "my", "shops"]],
    ["customer", "POST", ["v1", "my", "shops", SHOP, "open"]],
    ["customer", "POST", ["v1", "shops"]],
    ["customer", "GET", ["v1", "admin", "system", "status"]],
    ["seller", "GET", ["v1", "admin", "overview"]],
    ["seller", "POST", ["v1", "admin", "orders", "CK-1", "cancel"]],
    ["seller", "POST", ["v1", "checkout"]],
    ["seller", "GET", ["v1", "cart"]],
    ["seller", "GET", ["v1", "me", "orders"]],
    ["seller", "GET", ["v1", "products"]],
    ["admin", "GET", ["v1", "my", "shops"]],
    ["admin", "POST", ["v1", "my", "shops", SHOP, "products"]],
    ["admin", "POST", ["v1", "checkout"]],
    ["admin", "PUT", ["v1", "cart", "items", PRODUCT]],
    ["admin", "GET", ["v1", "categories"]],
    ["seller", "GET", ["v1", "admin", "system", "status"]],
    ["admin", "POST", ["v1", "shops"]],
  ];

  it.each(denied)(
    "%s portal answers 404 for %s %j and never reaches the API",
    async (portal, method, segments) => {
      const handlers = await handlersFor(portal);
      // The 401 is armed so that a leak would show up as session.refresh_required (the signal that a request was forwarded).
      upstreamStatus = 401;
      for (const cookie of [undefined, SESSION]) {
        const response = await call(handlers, method, segments, { cookie });
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ code: "bff.unknown_path" });
        expect(response.headers.getSetCookie()).toEqual([]);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
      expect(upstream).toEqual([]);
    },
  );

  it("decides before the CSRF check, so a foreign operation is a 404 even when it is also cross-site", async () => {
    const handlers = await handlersFor("customer");
    const response = await call(handlers, "POST", ["v1", "admin", "shops", SHOP, "approve"], {
      headers: { origin: "https://evil.example" },
      cookie: SESSION,
    });
    expect(response.status).toBe(404);
    expect(upstream).toEqual([]);
  });

  it("keeps the CSRF check for an allowed operation", async () => {
    const handlers = await handlersFor("customer");
    const response = await call(handlers, "POST", ["v1", "checkout"], {
      headers: { origin: "https://evil.example" },
      cookie: SESSION,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "csrf.rejected" });
    expect(upstream).toEqual([]);
  });

  it.each([
    ["customer", "GET", ["v1", "me"]],
    ["seller", "GET", ["v1", "me"]],
    ["admin", "GET", ["v1", "me"]],
    ["customer", "POST", ["v1", "checkout"]],
    ["seller", "POST", ["v1", "my", "shops", SHOP, "open"]],
    ["admin", "GET", ["v1", "admin", "overview"]],
    ["admin", "POST", ["v1", "admin", "shops", SHOP, "approve"]],
  ] as [Portal, Method, string[]][])(
    "%s portal still forwards the allowed %s %j with the bearer token",
    async (portal, method, segments) => {
      const handlers = await handlersFor(portal);
      const response = await call(handlers, method, segments, { cookie: "cicek_at=token; cicek_rt=current" });
      expect(response.status).toBe(200);
      expect(upstream).toHaveLength(1);
      expect(upstream[0]).toMatchObject({ method, authorization: "Bearer token" });
      expect(new URL(upstream[0]!.url).pathname).toBe(`/api/${segments.join("/")}`);
    },
  );

  it("still asks an allowed request with an expired token to renew, without cookies", async () => {
    const handlers = await handlersFor("seller");
    upstreamStatus = 401;
    const response = await call(handlers, "GET", ["v1", "my", "shops"], { cookie: SESSION });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "session.refresh_required" });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(upstream).toHaveLength(1);
  });

  it("forwards the query string of an allowed request and nothing of a denied one", async () => {
    const handlers = await handlersFor("admin");
    await call(handlers, "GET", ["v1", "admin", "orders"], {
      cookie: SESSION,
      search: "?page=2&status=Paid",
    });
    expect(new URL(upstream[0]!.url).search).toBe("?page=2&status=Paid");
    upstream = [];
    await call(handlers, "GET", ["v1", "my", "shops"], { cookie: SESSION, search: "?page=2" });
    expect(upstream).toEqual([]);
  });

  it("forwards no PATCH in any portal, whatever the path", async () => {
    for (const portal of ["customer", "seller", "admin"] as const) {
      const handlers = await handlersFor(portal);
      for (const segments of [
        ["v1", "me"],
        ["v1", "my", "shops", SHOP],
        ["v1", "admin", "shops", SHOP, "commission"],
      ]) {
        const response = await call(handlers, "PATCH", segments, { cookie: SESSION });
        expect(response.status, `${portal} ${segments.join("/")}`).toBe(404);
      }
    }
    expect(upstream).toEqual([]);
  });

  it("ignores method-override headers: the request method alone decides", async () => {
    const handlers = await handlersFor("customer");
    const overrides = {
      "x-http-method-override": "DELETE",
      "x-method-override": "PUT",
      "x-http-method": "POST",
    };
    const response = await call(handlers, "POST", ["v1", "me"], { headers: overrides, cookie: SESSION });
    expect(response.status).toBe(404); // POST /v1/me is not an operation
    expect(upstream).toEqual([]);

    const allowed = await call(handlers, "GET", ["v1", "me"], {
      headers: overrides,
      cookie: "cicek_at=t; cicek_rt=r",
    });
    expect(allowed.status).toBe(200);
    expect(upstream.map((entry) => entry.method)).toEqual(["GET"]);
  });

  it.each([
    ["case", ["v1", "Admin", "overview"]],
    ["dot segment", ["v1", "me", ".", "x"]],
    ["parent segment into admin", ["v1", "categories", "..", "admin", "overview"]],
    ["encoded slash", ["v1", "admin/overview"]],
    ["backslash", ["v1", "admin\\overview"]],
    ["empty segment", ["v1", "", "me"]],
    ["trailing empty segment", ["v1", "me", ""]],
    ["percent sign", ["v1", "%2e%2e", "me"]],
    ["control character", ["v1", "me\n"]],
    ["the token endpoints", ["v1", "auth", "login"]],
    ["the token endpoints, upper case", ["v1", "AUTH", "login"]],
  ])("rejects the ambiguous path (%s) in every portal without reaching the API", async (_name, segments) => {
    for (const portal of ["customer", "seller", "admin"] as const) {
      const handlers = await handlersFor(portal);
      for (const method of ["GET", "POST"] as const) {
        const response = await call(handlers, method, segments, { cookie: SESSION });
        expect(response.status, `${portal} ${method}`).toBe(404);
      }
    }
    expect(upstream).toEqual([]);
  });

  it("serves each portal's own allowed operations (no portal serves another's)", async () => {
    const cases: [Portal, Method, string[]][] = [
      ["customer", "GET", ["v1", "categories"]],
      ["customer", "GET", ["v1", "products"]],
      ["customer", "PUT", ["v1", "cart", "items", PRODUCT]],
      ["seller", "POST", ["v1", "shops"]],
      ["seller", "POST", ["v1", "my", "shops", SHOP, "images"]],
      ["admin", "GET", ["v1", "admin", "users"]],
    ];
    for (const [portal, method, segments] of cases) {
      const handlers = await handlersFor(portal);
      expect(
        (await call(handlers, method, segments, { cookie: "cicek_at=t; cicek_rt=r" })).status,
        `${portal} ${method}`,
      ).toBe(200);
    }
    expect(upstream).toHaveLength(cases.length);
  });
});
