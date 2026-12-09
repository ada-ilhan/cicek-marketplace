// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Refresh = { status: number; code?: string };

let refreshAnswers: Refresh[] = [];
let forwarded: (string | null)[] = [];

async function fakeApi(target: Request | URL | string, init?: RequestInit): Promise<Response> {
  const request = target instanceof Request ? target : new Request(target, init);
  if (!request.url.endsWith("/api/v1/auth/refresh")) {
    const authorization = request.headers.get("authorization");
    forwarded.push(authorization);
    return Response.json({}, { status: authorization === "Bearer new-access" ? 200 : 401 });
  }

  const answer = refreshAnswers.shift() ?? { status: 500 };
  if (answer.status !== 200) return Response.json({ code: answer.code }, { status: answer.status });
  const expires = new Date(Date.now() + 600_000).toISOString();
  return Response.json({
    accessToken: "new-access",
    accessTokenExpiresAt: expires,
    refreshToken: "new-refresh",
    refreshTokenExpiresAt: expires,
    user: { id: "u", email: "u@example.test", roles: [], permissions: [] },
  });
}

async function call(cookie: string) {
  const { GET } = await import("@/app/api/bff/[...path]/route");
  const request = new NextRequest("http://localhost:3000/api/bff/v1/me", { headers: { cookie } });
  return GET(request, { params: Promise.resolve({ path: ["v1", "me"] }) });
}

beforeAll(() => {
  Object.assign(process.env, {
    API_BASE_URL: "http://api.invalid",
    APP_ORIGIN: "http://localhost:3000",
    COOKIE_SECURE: "false",
  });
  vi.stubGlobal("fetch", fakeApi);
});

beforeEach(() => {
  refreshAnswers = [];
  forwarded = [];
});

describe("what a refresh answer does to the session cookies", () => {
  it("stores the new session and forwards with the new access token", async () => {
    refreshAnswers = [{ status: 200 }];

    const response = await call("cicek_rt=old");

    expect(response.status).toBe(200);
    expect(response.cookies.get("cicek_rt")?.value).toBe("new-refresh");
    expect(forwarded).toEqual(["Bearer new-access"]);
  });

  it.each([400, 401])("ends the session when the API says the token is unusable (%i)", async (status) => {
    refreshAnswers = [{ status, code: "auth.invalid_refresh_token" }];

    const response = await call("cicek_rt=old");

    expect(response.status).toBe(401);
    expect(response.cookies.get("cicek_rt")?.value).toBe("");
    expect(response.cookies.get("cicek_at")?.value).toBe("");
  });

  it.each(["cicek_rt=old", "cicek_at=stale; cicek_rt=old"])(
    "leaves the cookies alone and does not retry when another request won the rotation (%s)",
    async (cookie) => {
      refreshAnswers = [{ status: 409, code: "auth.refresh_superseded" }];

      const response = await call(cookie);

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "session.refresh_superseded" });
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(forwarded).not.toContain("Bearer new-access");
    },
  );

  it.each([
    [409, "concurrency.conflict"],
    [429, "rate_limited"],
    [500, undefined],
    [503, "service.unavailable"],
  ])("keeps the session when the refresh got no answer about the token (%i %s)", async (status, code) => {
    refreshAnswers = [{ status, ...(code ? { code } : {}) }];

    const response = await call("cicek_rt=old");

    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("leaves the winner's cookies in place whichever of two competing responses arrives last", async () => {
    refreshAnswers = [{ status: 200 }, { status: 409, code: "auth.refresh_superseded" }];

    const [winner, loser] = await Promise.all([call("cicek_rt=old"), call("cicek_rt=old")]);

    const cookiesSet = [winner, loser].map((response) => response.headers.getSetCookie().length);
    expect([...cookiesSet].sort()).toEqual([0, 2]);
  });
});
