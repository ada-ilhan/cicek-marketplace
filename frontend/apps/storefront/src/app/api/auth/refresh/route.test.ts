// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

let probeStatus = 401;
let refreshAnswer: { status: number; code?: string } = { status: 200 };
let calls: string[] = [];

async function fakeApi(target: Request | URL | string, init?: RequestInit): Promise<Response> {
  const request = target instanceof Request ? target : new Request(target, init);
  const path = new URL(request.url).pathname;
  calls.push(path);
  if (path === "/api/v1/me") {
    return probeStatus === 200
      ? Response.json({ id: "u", email: "u@example.test", roles: ["Customer"], permissions: [] })
      : Response.json({}, { status: probeStatus });
  }
  if (refreshAnswer.status !== 200) {
    return Response.json({ code: refreshAnswer.code }, { status: refreshAnswer.status });
  }
  const expires = new Date(Date.now() + 600_000).toISOString();
  return Response.json({
    accessToken: "new-access",
    accessTokenExpiresAt: expires,
    refreshToken: "new-refresh",
    refreshTokenExpiresAt: expires,
    user: { id: "u", email: "u@example.test", roles: ["Customer"], permissions: [] },
  });
}

async function renew(cookie: string, origin = "http://localhost:3000") {
  const { POST } = await import("./route");
  return POST(
    new NextRequest("http://localhost:3000/api/auth/refresh", {
      method: "POST",
      headers: { cookie, origin },
    }),
  );
}

beforeAll(() => {
  Object.assign(process.env, {
    API_BASE_URL: "http://api.invalid",
    APP_ORIGIN: "http://localhost:3000",
    PORTAL: "customer",
    CICEK_ENVIRONMENT: "development",
    COOKIE_SECURE: "false",
  });
  vi.stubGlobal("fetch", fakeApi);
});

beforeEach(() => {
  probeStatus = 401;
  refreshAnswer = { status: 200 };
  calls = [];
});

describe("POST /api/auth/refresh", () => {
  it("rejects a cross-site request without touching the session", async () => {
    const response = await renew("cicek_customer_rt=old", "https://elsewhere.example");

    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("stores the new session in HttpOnly cookies and returns no token", async () => {
    const response = await renew("cicek_customer_rt=old");

    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("");
    expect(response.cookies.get("cicek_customer_rt")?.value).toBe("new-refresh");
    expect(response.headers.getSetCookie().every((cookie) => /HttpOnly/i.test(cookie))).toBe(true);
    expect(calls).toEqual(["/api/v1/auth/refresh"]);
  });

  it("rotates nothing while the access token is still accepted", async () => {
    probeStatus = 200;

    const response = await renew("cicek_customer_at=current; cicek_customer_rt=current");

    expect(response.status).toBe(204);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(calls).toEqual(["/api/v1/me"]);
  });

  it("rotates when the access token is no longer accepted", async () => {
    const response = await renew("cicek_customer_at=stale; cicek_customer_rt=old");

    expect(response.status).toBe(204);
    expect(calls).toEqual(["/api/v1/me", "/api/v1/auth/refresh"]);
  });

  it("answers signed out, and clears nothing it should keep, when there is no refresh cookie", async () => {
    const response = await renew("cicek_customer_at=leftover");

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "session.signed_out" });
    expect(response.cookies.get("cicek_customer_at")?.value).toBe("");
    expect(calls).toEqual([]);
  });

  it.each([400, 401])("ends the session when the API says the token is unusable (%i)", async (status) => {
    refreshAnswer = { status, code: "auth.invalid_refresh_token" };

    const response = await renew("cicek_customer_rt=old");

    expect(response.status).toBe(401);
    expect(response.cookies.get("cicek_customer_rt")?.value).toBe("");
    expect(response.cookies.get("cicek_customer_at")?.value).toBe("");
  });

  it("leaves the cookies alone when another request won the rotation", async () => {
    refreshAnswer = { status: 409, code: "auth.refresh_superseded" };

    const response = await renew("cicek_customer_rt=old");

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "session.refresh_superseded" });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it.each([
    [409, "concurrency.conflict"],
    [429, "rate_limited"],
    [500, undefined],
    [503, "service.unavailable"],
  ])("keeps the session when the refresh got no answer about the token (%i %s)", async (status, code) => {
    refreshAnswer = { status, ...(code ? { code } : {}) };

    const response = await renew("cicek_customer_rt=old");

    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it.each([429, 500])("does not rotate when the session check itself fails (%i)", async (status) => {
    probeStatus = status;

    const response = await renew("cicek_customer_at=unknown; cicek_customer_rt=old");

    expect(response.status).toBe(503);
    expect(calls).toEqual(["/api/v1/me"]);
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});
