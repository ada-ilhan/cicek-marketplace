// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Portal } from "@/lib/server-config";

const ORIGIN = "http://localhost:3000";
const NEW_ACCESS = "new-access-secret";
const NEW_REFRESH = "new-refresh-secret";
const OLD_REFRESH = "old-refresh-secret";

type Roles = string[];
interface Call {
  path: string;
  body: unknown;
  authorization: string | null;
}

let calls: Call[] = [];
let sessionRoles: Roles = ["Customer"]; // roles in login / register / refresh answers
let meRoles: Roles | "malformed" = ["Customer"]; // roles in the /me answer
let meStatus = 200;
let loginStatus = 200;
let refreshStatus = 200;
let logoutBehaviour: "ok" | "throw" | "status-500" = "ok";

function sessionBody(roles: Roles) {
  const expires = new Date(Date.now() + 600_000).toISOString();
  return {
    accessToken: NEW_ACCESS,
    accessTokenExpiresAt: expires,
    refreshToken: NEW_REFRESH,
    refreshTokenExpiresAt: expires,
    user: { id: "u", email: "u@example.test", roles, permissions: [] },
  };
}

async function fakeApi(target: Request | URL | string, init?: RequestInit): Promise<Response> {
  const request = target instanceof Request ? target : new Request(target, init);
  const path = new URL(request.url).pathname;
  const text = request.method === "GET" ? "" : await request.text();
  calls.push({
    path,
    body: text ? (JSON.parse(text) as unknown) : undefined,
    authorization: request.headers.get("authorization"),
  });
  if (path === "/api/v1/me") {
    if (meStatus !== 200) return Response.json({}, { status: meStatus });
    if (meRoles === "malformed") return new Response("not json", { status: 200 });
    return Response.json({ id: "u", email: "u@example.test", roles: meRoles, permissions: [] });
  }
  if (path === "/api/v1/auth/logout") {
    if (logoutBehaviour === "throw") throw new Error(`network down (${text})`);
    return new Response(null, { status: logoutBehaviour === "ok" ? 204 : 500 });
  }
  if (path === "/api/v1/auth/login" || path === "/api/v1/auth/register") {
    if (loginStatus === 401) {
      return Response.json(
        {
          type: "https://tools.ietf.org/html/rfc9110#section-15.5.2",
          title: "Unauthorized",
          status: 401,
          detail: "The email or password is incorrect, or the account is temporarily locked.",
          code: "auth.invalid_credentials",
          traceId: "x",
        },
        { status: 401, headers: { "Content-Type": "application/problem+json" } },
      );
    }
    return Response.json(sessionBody(sessionRoles));
  }
  if (path === "/api/v1/auth/refresh") {
    if (refreshStatus === 409) {
      return Response.json({ code: "auth.refresh_superseded" }, { status: 409 });
    }
    return Response.json(sessionBody(sessionRoles));
  }
  return Response.json({}, { status: 404 });
}

async function load(portal: Portal) {
  vi.resetModules(); // serverConfig() caches its first result
  vi.stubEnv("API_BASE_URL", "http://api.invalid");
  vi.stubEnv("APP_ORIGIN", ORIGIN);
  vi.stubEnv("PORTAL", portal);
  vi.stubEnv("CICEK_ENVIRONMENT", "development");
  vi.stubEnv("COOKIE_SECURE", "false");
  return {
    login: (await import("@/app/api/auth/login/route")).POST,
    register: (await import("@/app/api/auth/register/route")).POST,
    refresh: (await import("@/app/api/auth/refresh/route")).POST,
    bff: await import("@/app/api/bff/[...path]/route"),
  };
}

function post(path: string, init: { body?: unknown; cookie?: string } = {}) {
  const headers = new Headers({ origin: ORIGIN, "content-type": "application/json" });
  if (init.cookie) headers.set("cookie", init.cookie);
  return new NextRequest(`${ORIGIN}${path}`, {
    method: "POST",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

const CREDENTIALS = { email: "someone@example.test", password: "Password-12345" };
const REGISTRATION = { email: "someone@example.test", password: "Password-12345" };

const logoutCalls = () => calls.filter((call) => call.path === "/api/v1/auth/logout");
const setCookieNames = (response: Response) =>
  response.headers.getSetCookie().map((cookie) => cookie.split("=")[0]!);

let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  calls = [];
  sessionRoles = ["Customer"];
  meRoles = ["Customer"];
  meStatus = 200;
  loginStatus = 200;
  refreshStatus = 200;
  logoutBehaviour = "ok";
  vi.stubGlobal("fetch", fakeApi);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("login admission", () => {
  it.each<[Portal, Roles]>([
    ["customer", ["Customer"]],
    ["customer", ["FloristOwner"]],
    ["seller", ["Customer"]],
    ["seller", ["FloristStaff"]],
    ["admin", ["Administrator"]],
    ["admin", ["Support"]],
    ["all", ["Customer"]],
    ["all", ["Administrator"]],
  ])(
    "admits %s portal, roles %j: only this portal's cookies, no token in the body",
    async (portal, roles) => {
      sessionRoles = roles;
      const { login } = await load(portal);

      const response = await login(post("/api/auth/login", { body: CREDENTIALS }));

      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain(NEW_ACCESS);
      expect(text).not.toContain(NEW_REFRESH);
      expect(JSON.parse(text)).toEqual({ user: expect.objectContaining({ roles }) });
      expect(setCookieNames(response)).toEqual(
        expect.arrayContaining([`cicek_${portal}_at`, `cicek_${portal}_rt`]),
      );
      // The two session cookies plus the four dead legacy names; no other portal's cookie is written.
      expect(
        setCookieNames(response).filter((name) => name.startsWith("cicek_") && name.includes("_at")),
      ).toContain(`cicek_${portal}_at`);
      for (const other of ["customer", "seller", "admin", "all"].filter((name) => name !== portal)) {
        expect(setCookieNames(response)).not.toContain(`cicek_${other}_at`);
        expect(setCookieNames(response)).not.toContain(`cicek_${other}_rt`);
      }
      expect(logoutCalls()).toHaveLength(0);
    },
  );

  it.each<[Portal, Roles]>([
    ["customer", ["Administrator"]],
    ["customer", ["Support"]],
    ["customer", ["Finance"]],
    ["customer", ["Customer", "Administrator"]],
    ["seller", ["FloristOwner", "Support"]],
    ["seller", ["Administrator"]],
    ["seller", []],
    ["admin", ["Customer"]],
    ["admin", ["FloristOwner"]],
    ["admin", ["Finance"]],
    ["admin", []],
  ])(
    "denies %s portal, roles %j: no cookie, the new session revoked, a generic answer",
    async (portal, roles) => {
      sessionRoles = roles;
      const { login } = await load(portal);

      const response = await login(post("/api/auth/login", { body: CREDENTIALS }));

      expect(response.status).toBe(401);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")).toContain("application/problem+json");
      const text = await response.text();
      expect(text).not.toContain(NEW_ACCESS);
      expect(text).not.toContain(NEW_REFRESH);
      expect(text).not.toMatch(/Administrator|Support|Finance|Customer|FloristOwner|portal|role/i);
      expect(JSON.parse(text)).toMatchObject({
        status: 401,
        title: "Unauthorized",
        code: "auth.invalid_credentials",
      });
      // Exactly the family just created is revoked, with the new token.
      expect(logoutCalls()).toEqual([expect.objectContaining({ body: { refreshToken: NEW_REFRESH } })]);
    },
  );

  it("answers a denied identity exactly like a wrong password (status, headers, body keys, code, title, detail)", async () => {
    const { login } = await load("customer");
    loginStatus = 401;
    const wrong = await login(post("/api/auth/login", { body: CREDENTIALS }));
    const wrongBody = (await wrong.json()) as Record<string, unknown>;

    loginStatus = 200;
    sessionRoles = ["Administrator"];
    const denied = await login(post("/api/auth/login", { body: CREDENTIALS }));
    const deniedBody = (await denied.json()) as Record<string, unknown>;

    expect(denied.status).toBe(wrong.status);
    expect(denied.headers.get("content-type")).toBe(wrong.headers.get("content-type"));
    expect(denied.headers.get("cache-control")).toBe(wrong.headers.get("cache-control"));
    expect(denied.headers.getSetCookie()).toEqual(wrong.headers.getSetCookie());
    expect(Object.keys(deniedBody).sort()).toEqual(Object.keys(wrongBody).sort());
    for (const key of ["type", "title", "status", "detail", "code"]) {
      expect(deniedBody[key], key).toBe(wrongBody[key]);
    }
  });

  it("neither sets nor clears any cookie on a denial, so a valid session of this portal survives it", async () => {
    sessionRoles = ["Administrator"];
    const { login } = await load("customer");

    const response = await login(
      post("/api/auth/login", {
        body: CREDENTIALS,
        cookie: "cicek_customer_at=existing-access; cicek_customer_rt=existing-refresh",
      }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
    // Only the denied family is revoked, never the one in the request's cookies.
    expect(logoutCalls().map((call) => call.body)).toEqual([{ refreshToken: NEW_REFRESH }]);
  });

  it.each(["throw", "status-500"] as const)(
    "still answers generically when the revocation fails (%s): retried once, logged without a token",
    async (behaviour) => {
      sessionRoles = ["Administrator"];
      logoutBehaviour = behaviour;
      const { login } = await load("customer");

      const response = await login(post("/api/auth/login", { body: CREDENTIALS }));

      expect(response.status).toBe(401);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await response.text()).not.toContain(NEW_REFRESH);
      expect(logoutCalls()).toHaveLength(2);
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain(NEW_REFRESH);
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain(NEW_ACCESS);
    },
  );

  it("passes the API's own failures through unchanged and runs no admission or revocation on them", async () => {
    loginStatus = 401;
    const { login } = await load("admin");

    const response = await login(post("/api/auth/login", { body: CREDENTIALS }));

    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(logoutCalls()).toHaveLength(0);
  });

  it("expires the legacy shared cookies on a successful sign-in only", async () => {
    const { login } = await load("seller");
    const ok = await login(post("/api/auth/login", { body: CREDENTIALS }));
    expect(setCookieNames(ok)).toEqual(
      expect.arrayContaining(["cicek_at", "cicek_rt", "__Host-cicek_at", "__Host-cicek_rt"]),
    );

    sessionRoles = ["Administrator"];
    const denied = await login(post("/api/auth/login", { body: CREDENTIALS }));
    expect(denied.headers.getSetCookie()).toEqual([]);
  });
});

describe("registration admission", () => {
  it.each<Portal>(["customer", "seller", "all"])(
    "signs a new customer in on the %s portal",
    async (portal) => {
      const { register } = await load(portal);

      const response = await register(post("/api/auth/register", { body: REGISTRATION }));

      expect(response.status).toBe(200);
      expect(setCookieNames(response)).toEqual(
        expect.arrayContaining([`cicek_${portal}_at`, `cicek_${portal}_rt`]),
      );
      expect(await response.text()).not.toContain(NEW_REFRESH);
    },
  );

  it("goes through the same admission as login: a session for a refused identity is revoked, not set", async () => {
    sessionRoles = ["Administrator"];
    const { register } = await load("customer");

    const response = await register(post("/api/auth/register", { body: REGISTRATION }));

    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(logoutCalls()).toEqual([expect.objectContaining({ body: { refreshToken: NEW_REFRESH } })]);
  });

  it("has no administrator registration: the route does not exist there and the API is never called", async () => {
    const { register } = await load("admin");

    const response = await register(post("/api/auth/register", { body: REGISTRATION }));

    expect(response.status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe("refresh admission", () => {
  const cookie = (portal: Portal) => `cicek_${portal}_at=stale-access; cicek_${portal}_rt=${OLD_REFRESH}`;

  it("keeps an admitted session without rotating (the /me shortcut)", async () => {
    const { refresh } = await load("customer");

    const response = await refresh(post("/api/auth/refresh", { cookie: cookie("customer") }));

    expect(response.status).toBe(204);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(calls.map((call) => call.path)).toEqual(["/api/v1/me"]);
  });

  it("ends the session of an identity the portal no longer admits, on the /me shortcut, without rotating", async () => {
    meRoles = ["Customer", "Administrator"]; // a role was added after sign-in
    const { refresh } = await load("customer");

    const response = await refresh(post("/api/auth/refresh", { cookie: cookie("customer") }));

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "session.signed_out" });
    expect(setCookieNames(response).sort()).toEqual(["cicek_customer_at", "cicek_customer_rt"]);
    // The family is revoked through the refresh token in the cookie; nothing was rotated.
    expect(calls.map((call) => call.path)).toEqual(["/api/v1/me", "/api/v1/auth/logout"]);
    expect(logoutCalls()[0]!.body).toEqual({ refreshToken: OLD_REFRESH });
  });

  it("revokes the freshly rotated successor when the rotation yields an identity the portal does not admit", async () => {
    meStatus = 401;
    sessionRoles = ["Support"];
    const { refresh } = await load("seller");

    const response = await refresh(post("/api/auth/refresh", { cookie: cookie("seller") }));

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "session.signed_out" });
    expect(setCookieNames(response).sort()).toEqual(["cicek_seller_at", "cicek_seller_rt"]);
    expect(calls.map((call) => call.path)).toEqual([
      "/api/v1/me",
      "/api/v1/auth/refresh",
      "/api/v1/auth/logout",
    ]);
    // The successor, not the presented token (which the rotation already used up).
    expect(logoutCalls()[0]!.body).toEqual({ refreshToken: NEW_REFRESH });
  });

  it("rotates normally for an admitted identity", async () => {
    meStatus = 401;
    sessionRoles = ["Administrator"];
    const { refresh } = await load("admin");

    const response = await refresh(post("/api/auth/refresh", { cookie: cookie("admin") }));

    expect(response.status).toBe(204);
    expect(setCookieNames(response).sort()).toEqual(["cicek_admin_at", "cicek_admin_rt"]);
    expect(logoutCalls()).toHaveLength(0);
  });

  it("does not run admission or revocation when another request won the rotation (409), and leaves the cookies alone", async () => {
    meStatus = 401;
    refreshStatus = 409;
    sessionRoles = ["Administrator"];
    const { refresh } = await load("customer");

    const response = await refresh(post("/api/auth/refresh", { cookie: cookie("customer") }));

    expect(response.status).toBe(409);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(logoutCalls()).toHaveLength(0);
  });

  it("keeps the cookies when the session check gets no answer, whatever the roles would have been", async () => {
    meStatus = 500;
    const { refresh } = await load("customer");

    const response = await refresh(post("/api/auth/refresh", { cookie: cookie("customer") }));

    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(calls.map((call) => call.path)).toEqual(["/api/v1/me"]);
  });

  it("answers a denied refresh even when the revocation fails, and still clears only this portal's cookies", async () => {
    meRoles = ["Administrator"];
    logoutBehaviour = "throw";
    const { refresh } = await load("customer");

    const response = await refresh(post("/api/auth/refresh", { cookie: cookie("customer") }));

    expect(response.status).toBe(401);
    expect(setCookieNames(response).sort()).toEqual(["cicek_customer_at", "cicek_customer_rt"]);
    expect(logoutCalls()).toHaveLength(2);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(OLD_REFRESH);
  });

  it("ignores another portal's and the legacy cookies: there is no session to renew", async () => {
    const { refresh } = await load("customer");

    for (const foreign of [
      "cicek_seller_rt=r; cicek_seller_at=a",
      "cicek_admin_rt=r",
      "cicek_rt=r; cicek_at=a",
      "__Host-cicek_rt=r",
    ]) {
      calls = [];
      const response = await refresh(post("/api/auth/refresh", { cookie: foreign }));
      expect(response.status, foreign).toBe(401);
      expect(setCookieNames(response).sort(), foreign).toEqual(["cicek_customer_at", "cicek_customer_rt"]);
      expect(calls, foreign).toEqual([]);
    }
  });
});

describe("BFF /v1/me admission", () => {
  const callMe = async (portal: Portal) => {
    const { bff } = await load(portal);
    const request = new NextRequest(`${ORIGIN}/api/bff/v1/me`, {
      method: "GET",
      headers: { origin: ORIGIN, cookie: `cicek_${portal}_at=a; cicek_${portal}_rt=r` },
    });
    return bff.GET(request, { params: Promise.resolve({ path: ["v1", "me"] }) });
  };

  it("passes an admitted identity's answer through unchanged", async () => {
    meRoles = ["Customer"];
    const response = await callMe("customer");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ roles: ["Customer"] });
  });

  it("refuses an identity the portal does not admit with a generic 403, no cookie change and no roles in the answer", async () => {
    meRoles = ["Administrator"];
    const response = await callMe("customer");
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ code: "portal.not_admitted", status: 403 });
    expect(text).not.toMatch(/Administrator|roles/);
  });

  it("fails closed on an unreadable answer, even in the unrestricted development portal", async () => {
    meRoles = "malformed";
    for (const portal of ["customer", "all"] as const) {
      const response = await callMe(portal);
      expect(response.status, portal).toBe(403);
    }
  });

  it("does not interpret failures: a non-2xx answer passes through", async () => {
    meStatus = 500;
    const response = await callMe("customer");
    expect(response.status).toBe(500);
  });

  it("leaves every other operation's answer alone", async () => {
    const { bff } = await load("customer");
    const request = new NextRequest(`${ORIGIN}/api/bff/v1/categories`, {
      method: "GET",
      headers: { origin: ORIGIN },
    });
    const response = await bff.GET(request, { params: Promise.resolve({ path: ["v1", "categories"] }) });
    expect(response.status).toBe(404); // the fake API's answer, passed through as it is
  });
});
