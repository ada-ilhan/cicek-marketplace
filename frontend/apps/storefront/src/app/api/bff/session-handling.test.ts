// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

let upstreamStatus = 200;
let upstreamHeaders: Record<string, string> = {};
let upstreamBody: Record<string, unknown> = {};
let calls: string[] = [];

async function fakeApi(target: Request | URL | string, init?: RequestInit): Promise<Response> {
  const request = target instanceof Request ? target : new Request(target, init);
  calls.push(new URL(request.url).pathname);
  return Response.json(upstreamBody, { status: upstreamStatus, headers: upstreamHeaders });
}

// The portal allow-list admits GET only on reads and POST only on writes, so each method uses an operation it allows.
const operations = {
  GET: { segments: ["v1", "cart"], upstream: "/api/v1/cart" },
  POST: { segments: ["v1", "checkout"], upstream: "/api/v1/checkout" },
} as const;

async function call(method: "GET" | "POST", cookie: string) {
  const handlers = await import("@/app/api/bff/[...path]/route");
  const { segments } = operations[method];
  const request = new NextRequest(`http://localhost:3000/api/bff/${segments.join("/")}`, {
    method,
    headers: { cookie, origin: "http://localhost:3000" },
  });
  return handlers[method](request, { params: Promise.resolve({ path: [...segments] }) });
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
  upstreamStatus = 200;
  upstreamHeaders = {};
  upstreamBody = {};
  calls = [];
});

describe("the data proxy and the session", () => {
  it.each([
    ["GET", "cicek_customer_rt=current"],
    ["GET", "cicek_customer_at=stale; cicek_customer_rt=current"],
    ["POST", "cicek_customer_rt=current"],
  ] as const)(
    "asks the browser to renew and never exchanges the refresh token (%s %s)",
    async (method, cookie) => {
      upstreamStatus = 401;

      const response = await call(method, cookie);

      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: "session.refresh_required" });
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(calls).toEqual([operations[method].upstream]);
    },
  );

  it("passes a refusal through when there is nothing to renew with", async () => {
    upstreamStatus = 401;

    const response = await call("GET", "");

    expect(response.status).toBe(401);
    expect(await response.json()).not.toMatchObject({ code: "session.refresh_required" });
  });

  it.each([200, 403, 409, 429, 500])(
    "passes an upstream %i through without touching cookies",
    async (status) => {
      upstreamStatus = status;

      const response = await call("POST", "cicek_customer_at=current; cicek_customer_rt=current");

      expect(response.status).toBe(status);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(calls).toEqual([operations.POST.upstream]);
    },
  );

  it("forwards Retry-After and the problem code of a limit refusal, and no other upstream header", async () => {
    upstreamStatus = 429;
    upstreamHeaders = { "retry-after": "3600", "x-internal-detail": "must-not-leak" };
    upstreamBody = { code: "shop.application_limit_reached", status: 429 };

    const response = await call("POST", "cicek_customer_at=current; cicek_customer_rt=current");

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("3600");
    expect(response.headers.get("x-internal-detail")).toBeNull();
    expect(await response.json()).toMatchObject({ code: "shop.application_limit_reached" });
  });
});
