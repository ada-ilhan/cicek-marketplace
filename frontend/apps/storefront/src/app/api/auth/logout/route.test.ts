// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Answer = { status: number; body?: unknown } | { throws: Error } | { hang: true };

let answer: Answer = { status: 204 };
let calls: { path: string; body: string; headers: Headers }[] = [];

async function fakeApi(target: Request | URL | string, init?: RequestInit): Promise<Response> {
  const request = target instanceof Request ? target : new Request(target, init);
  calls.push({
    path: new URL(request.url).pathname,
    body: await request.clone().text(),
    headers: request.headers,
  });
  if ("throws" in answer) throw answer.throws;
  if ("hang" in answer) {
    // An API that never answers: only the request's own signal can end the wait.
    return new Promise<Response>((_, reject) => {
      if (request.signal.aborted) reject(request.signal.reason);
      request.signal.addEventListener("abort", () => reject(request.signal.reason));
    });
  }
  return answer.status === 204
    ? new Response(null, { status: 204 })
    : Response.json(answer.body ?? {}, { status: answer.status });
}

async function signOut(cookie: string, origin = "http://localhost:3000") {
  const { POST } = await import("./route");
  return POST(
    new NextRequest("http://localhost:3000/api/auth/logout", { method: "POST", headers: { cookie, origin } }),
  );
}

const BOTH = "cicek_customer_at=access-secret; cicek_customer_rt=refresh-secret";

function expectCookiesCleared(response: Response) {
  const cookies = response.headers.getSetCookie();
  // This portal's pair, plus the eight dead names (the pre-portal shared cookies and those of the removed combined portal),
  // expired as cleanup.
  expect(cookies).toHaveLength(10);
  for (const name of [
    "cicek_customer_at",
    "cicek_customer_rt",
    "cicek_at",
    "cicek_rt",
    "__Host-cicek_at",
    "__Host-cicek_rt",
    "cicek_all_at",
    "cicek_all_rt",
    "__Host-cicek_all_at",
    "__Host-cicek_all_rt",
  ]) {
    const cookie = cookies.find((value) => value.startsWith(`${name}=;`));
    expect(cookie, name).toBeDefined();
    expect(cookie).toMatch(/Max-Age=0/i);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Path=\//i);
  }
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
  answer = { status: 204 };
  calls = [];
});

describe("POST /api/auth/logout", () => {
  it("rejects a cross-site request without revoking anything or touching the cookies", async () => {
    const response = await signOut(BOTH, "https://elsewhere.example");

    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("clears the cookies and answers 204 when there is no refresh token to revoke", async () => {
    const response = await signOut("cicek_customer_at=leftover");

    expect(response.status).toBe(204);
    expectCookiesCleared(response);
    expect(calls).toEqual([]);
  });

  it.each([200, 204])(
    "confirms the sign-out and clears the cookies when the API revokes (%i)",
    async (status) => {
      answer = { status };

      const response = await signOut(BOTH);

      expect(response.status).toBe(204);
      expectCookiesCleared(response);
      expect(calls.map((call) => call.path)).toEqual(["/api/v1/auth/logout"]);
      expect(JSON.parse(calls[0]!.body)).toEqual({ refreshToken: "refresh-secret" });
    },
  );

  it("treats a malformed token (400) as nothing to revoke", async () => {
    answer = { status: 400, body: { code: "validation_failed" } };

    const response = await signOut(BOTH);

    expect(response.status).toBe(204);
    expectCookiesCleared(response);
  });

  it.each([
    [401, "a gateway answer, never the anonymous endpoint's"],
    [404, "a misrouted upstream"],
    [429, "rate limited"],
    [500, "a server error"],
    [503, "the revocation could not take its lock in time"],
    [302, "an unexpected redirect status"],
    [418, "an unexpected status"],
  ])(
    "says the revocation is unconfirmed, and still clears the cookies, when the API answers %i (%s)",
    async (status) => {
      answer = { status, body: { detail: "internal-detail-must-not-leak", code: "service.unavailable" } };

      const response = await signOut(BOTH);

      await expectUnconfirmed(response);
      expect(calls).toHaveLength(1); // no retry
    },
  );

  it.each([
    ["the API is unreachable", new TypeError("fetch failed: refresh-secret")],
    ["the API does not answer in time", new DOMException("The operation timed out.", "TimeoutError")],
  ])("says the revocation is unconfirmed, and still clears the cookies, when %s", async (_, error) => {
    answer = { throws: error };

    const response = await signOut(BOTH);

    await expectUnconfirmed(response);
    expect(calls).toHaveLength(1); // no retry
  });

  it("ends the wait for a hung API after the bound and reports the revocation as unconfirmed", async () => {
    answer = { hang: true };
    // The bound itself is the real AbortSignal.timeout(5000); here it is replaced by a signal that has already fired.
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")));

    const response = await signOut(BOTH);

    expect(timeout).toHaveBeenCalledWith(5_000);
    await expectUnconfirmed(response);
    expect(calls).toHaveLength(1);
    timeout.mockRestore();
  });

  it("sends the API only the token in the body, never the browser's cookies or an authorization header", async () => {
    await signOut(BOTH);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get("cookie")).toBeNull();
    expect(calls[0]!.headers.get("authorization")).toBeNull();
    expect(calls[0]!.body).toBe(JSON.stringify({ refreshToken: "refresh-secret" }));
  });
});

async function expectUnconfirmed(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("content-type")).toContain("application/problem+json");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expectCookiesCleared(response);

  const text = await response.text();
  expect(JSON.parse(text)).toMatchObject({ status: 503, code: "session.logout_unconfirmed" });
  for (const secret of [
    "refresh-secret",
    "access-secret",
    "internal-detail-must-not-leak",
    "fetch failed",
    "service.unavailable",
  ]) {
    expect(text).not.toContain(secret);
  }
}
