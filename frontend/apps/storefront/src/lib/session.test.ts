// @vitest-environment node
import { NextResponse } from "next/server";
import { describe, expect, it, vi } from "vitest";
import type { Portal } from "./server-config";

vi.mock("server-only", () => ({}));

const PORTALS: Portal[] = ["customer", "seller", "admin"];
const SESSION = {
  accessToken: "access-token",
  accessTokenExpiresAt: "2030-01-01T00:00:00.000Z",
  refreshToken: "refresh-token",
  refreshTokenExpiresAt: "2030-02-01T00:00:00.000Z",
  user: { id: "u", email: "u@example.test", roles: ["Customer"], permissions: [] },
};

async function session() {
  return import("./session");
}

describe("portal session cookies", () => {
  it("names one distinct pair per portal and cookie mode, with no overlap", async () => {
    const { cookieNames } = await session();
    const names = PORTALS.flatMap((portal) =>
      [false, true].flatMap((cookieSecure) => Object.values(cookieNames({ portal, cookieSecure }))),
    );
    expect(new Set(names).size).toBe(names.length);
    expect(cookieNames({ portal: "seller", cookieSecure: false })).toEqual({
      access: "cicek_seller_at",
      refresh: "cicek_seller_rt",
    });
    expect(cookieNames({ portal: "admin", cookieSecure: true })).toEqual({
      access: "__Host-cicek_admin_at",
      refresh: "__Host-cicek_admin_rt",
    });
  });

  it("never reuses a pre-portal shared name", async () => {
    const { cookieNames } = await session();
    const legacy = [
      "cicek_at",
      "cicek_rt",
      "__Host-cicek_at",
      "__Host-cicek_rt",
      "cicek_all_at",
      "cicek_all_rt",
      "__Host-cicek_all_at",
      "__Host-cicek_all_rt",
    ];
    for (const portal of PORTALS) {
      for (const cookieSecure of [false, true]) {
        expect(legacy).not.toContain(cookieNames({ portal, cookieSecure }).access);
        expect(legacy).not.toContain(cookieNames({ portal, cookieSecure }).refresh);
      }
    }
  });

  it("reads only this portal's cookies: another portal's and the legacy ones are invisible", async () => {
    const { readSessionTokens } = await session();
    const entries: [string, string][] = [
      ["cicek_customer_at", "customer-access"],
      ["cicek_customer_rt", "customer-refresh"],
      ["cicek_at", "legacy-access"],
      ["cicek_rt", "legacy-refresh"],
      ["cicek_all_at", "removed-combined-access"],
      ["cicek_all_rt", "removed-combined-refresh"],
      ["__Host-cicek_seller_rt", "secure-seller-refresh"],
    ];
    const jar = new Map(entries.map(([name, value]) => [name, { value }]));
    expect(readSessionTokens(jar, { portal: "seller", cookieSecure: false })).toEqual({
      accessToken: undefined,
      refreshToken: undefined,
    });
    expect(readSessionTokens(jar, { portal: "customer", cookieSecure: false })).toEqual({
      accessToken: "customer-access",
      refreshToken: "customer-refresh",
    });
    expect(readSessionTokens(jar, { portal: "customer", cookieSecure: true }).refreshToken).toBeUndefined();
    expect(readSessionTokens(jar, { portal: "seller", cookieSecure: true }).refreshToken).toBe(
      "secure-seller-refresh",
    );
  });

  it.each(PORTALS)(
    "sets %s cookies HttpOnly, SameSite=Lax, Path=/, host-only (no Domain), Secure when configured",
    async (portal) => {
      const { setSessionCookies } = await session();
      for (const cookieSecure of [false, true]) {
        const response = NextResponse.json({});
        setSessionCookies(response, SESSION, { portal, cookieSecure });
        const cookies = response.headers.getSetCookie();
        expect(cookies).toHaveLength(2);
        for (const cookie of cookies) {
          expect(cookie).toMatch(/HttpOnly/i);
          expect(cookie).toMatch(/SameSite=lax/i);
          expect(cookie).toMatch(/Path=\//i);
          expect(cookie).not.toMatch(/Domain=/i);
          expect(/;\s*Secure/i.test(cookie), cookie).toBe(cookieSecure);
          expect(cookie.startsWith(cookieSecure ? "__Host-" : "cicek_")).toBe(true);
        }
      }
    },
  );

  it("lives as long as the token has left on the server clock, so a five-minute administrator token stays five minutes", async () => {
    const { setSessionCookies } = await session();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2030-06-01T12:00:00.000Z"));
      const response = NextResponse.json({});
      setSessionCookies(
        response,
        {
          ...SESSION,
          accessTokenExpiresAt: "2030-06-01T12:05:00.000Z",
          refreshTokenExpiresAt: "2030-06-08T12:00:00.000Z",
        },
        { portal: "admin", cookieSecure: false },
      );
      const access = response.headers.getSetCookie().find((cookie) => cookie.startsWith("cicek_admin_at="))!;
      expect(access).toMatch(/Max-Age=300(;|$)/i);
      // A token that is already over is never stored with a zero or negative age (that would delete a cookie we just set).
      const late = NextResponse.json({});
      setSessionCookies(
        late,
        { ...SESSION, accessTokenExpiresAt: "2030-06-01T11:59:00.000Z" },
        { portal: "admin", cookieSecure: false },
      );
      expect(late.headers.getSetCookie().find((cookie) => cookie.startsWith("cicek_admin_at="))).toMatch(
        /Max-Age=1(;|$)/i,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears only this portal's pair", async () => {
    const { clearSessionCookies } = await session();
    const response = NextResponse.json({});
    clearSessionCookies(response, { portal: "admin", cookieSecure: false });
    const cookies = response.headers.getSetCookie();
    expect(cookies.map((cookie) => cookie.split("=")[0]).sort()).toEqual([
      "cicek_admin_at",
      "cicek_admin_rt",
    ]);
    for (const cookie of cookies) expect(cookie).toMatch(/Max-Age=0/i);
  });

  it("expires the eight legacy names (shared and removed combined portal) with attributes that browsers accept, and no other cookie", async () => {
    const { expireLegacySessionCookies } = await session();
    for (const cookieSecure of [false, true]) {
      const response = NextResponse.json({});
      expireLegacySessionCookies(response, { portal: "customer", cookieSecure });
      const cookies = response.headers.getSetCookie();
      expect(cookies.map((cookie) => cookie.split("=")[0]).sort()).toEqual([
        "__Host-cicek_all_at",
        "__Host-cicek_all_rt",
        "__Host-cicek_at",
        "__Host-cicek_rt",
        "cicek_all_at",
        "cicek_all_rt",
        "cicek_at",
        "cicek_rt",
      ]);
      for (const cookie of cookies) {
        expect(cookie).toMatch(/Max-Age=0/i);
        expect(cookie).toMatch(/Path=\//i);
        expect(cookie).not.toMatch(/Domain=/i);
        // A __Host- cookie can be written (and so expired) only with Secure.
        if (cookie.startsWith("__Host-")) expect(cookie).toMatch(/;\s*Secure/i);
      }
    }
  });
});
