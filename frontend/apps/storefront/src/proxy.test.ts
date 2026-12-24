// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

type Portal = "customer" | "seller" | "admin";

const SHOP = "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69";

async function proxyFor(portal: Portal, appOrigin = "http://localhost:3000") {
  vi.resetModules(); // serverConfig() caches its first result, so every portal gets a fresh module graph
  vi.stubEnv("API_BASE_URL", "http://api.invalid");
  vi.stubEnv("APP_ORIGIN", appOrigin);
  vi.stubEnv("PORTAL", portal);
  vi.stubEnv("CICEK_ENVIRONMENT", "development");
  vi.stubEnv("COOKIE_SECURE", "false");
  return import("./proxy");
}

function request(
  path: string,
  init: { method?: string; cookie?: string; headers?: Record<string, string>; base?: string } = {},
) {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  return new NextRequest(new URL(path, init.base ?? "http://localhost:3000"), {
    method: init.method ?? "GET",
    headers,
  });
}

const continues = (response: Response) => response.headers.get("x-middleware-next") === "1";

afterEach(() => vi.unstubAllEnvs());

describe("portal boundary in the proxy", () => {
  const foreign: [Portal, string][] = [
    ["customer", "/admin"],
    ["customer", "/admin/users"],
    ["customer", "/seller"],
    ["customer", `/seller/shops/${SHOP}/products/new`],
    ["seller", "/admin"],
    ["seller", "/account"],
    ["seller", "/cart"],
    ["seller", "/products"],
    ["seller", "/shops/rose"],
    ["admin", "/seller"],
    ["admin", "/account/orders"],
    ["admin", "/register"],
    ["admin", "/products"],
  ];

  it.each(foreign)("%s portal answers 404 for %s, with or without a session cookie", async (portal, path) => {
    const { proxy } = await proxyFor(portal);
    for (const cookie of [
      undefined,
      `cicek_${portal}_rt=current`,
      `__Host-cicek_${portal}_rt=current; cicek_${portal}_at=x`,
    ]) {
      const response = proxy(request(path, { cookie }));
      expect(response.status, `${portal} ${path} ${cookie ?? "(no cookie)"}`).toBe(404);
      // A 404 decided before authentication: no login redirect, no cookie change, nothing cacheable.
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(continues(response)).toBe(false);
    }
  });

  it("answers an unclassified or ambiguous path with the same 404 in every portal", async () => {
    for (const portal of ["customer", "seller", "admin"] as const) {
      const { proxy } = await proxyFor(portal);
      for (const path of [
        "/nope",
        "/admin/",
        "/%61dmin",
        "/ADMIN",
        "/admin//users",
        "/api/other",
        "/seller/shops/x",
      ]) {
        const response = proxy(request(path, { cookie: `cicek_${portal}_rt=current` }));
        expect(response.status, `${portal} ${path}`).toBe(404);
      }
    }
  });

  it("redirects an anonymous visitor of a served private page to login, on the configured origin", async () => {
    for (const [portal, path] of [
      ["customer", "/account"],
      ["customer", "/cart"],
      ["seller", "/seller"],
      ["admin", "/admin/users"],
    ] as const) {
      const { proxy } = await proxyFor(portal);
      const response = proxy(request(path));
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        `http://localhost:3000/login?next=${encodeURIComponent(path)}`,
      );
    }
  });

  it("keeps the query string in the post-login destination", async () => {
    const { proxy } = await proxyFor("admin");
    const response = proxy(request("/admin/shops?status=PendingApproval"));
    expect(response.headers.get("location")).toBe(
      `http://localhost:3000/login?next=${encodeURIComponent("/admin/shops?status=PendingApproval")}`,
    );
  });

  it("lets a served private page through when a session cookie is present", async () => {
    const { proxy } = await proxyFor("seller");
    expect(continues(proxy(request("/seller", { cookie: "cicek_seller_rt=current" })))).toBe(true);
    expect(continues(proxy(request(`/seller/shops/${SHOP}`, { cookie: "cicek_seller_rt=current" })))).toBe(
      true,
    );
  });

  it("accepts only the session cookie name this deployment sets", async () => {
    const plain = await proxyFor("seller");
    expect(plain.proxy(request("/seller", { cookie: "__Host-cicek_seller_rt=current" })).status).toBe(307);
    vi.stubEnv("COOKIE_SECURE", "true");
    vi.resetModules();
    vi.stubEnv("PORTAL", "seller");
    const secure = await import("./proxy");
    expect(secure.proxy(request("/seller", { cookie: "cicek_seller_rt=current" })).status).toBe(307);
    expect(continues(secure.proxy(request("/seller", { cookie: "__Host-cicek_seller_rt=current" })))).toBe(
      true,
    );
  });

  it("accepts only this portal's session cookie: another portal's and the legacy shared names grant nothing", async () => {
    for (const [portal, path] of [
      ["customer", "/account"],
      ["seller", "/seller"],
      ["admin", "/admin"],
    ] as const) {
      const { proxy } = await proxyFor(portal);
      const others = (["customer", "seller", "admin"] as const).filter((other) => other !== portal);
      for (const cookie of [
        ...others.map((other) => `cicek_${other}_rt=current`),
        "cicek_rt=current",
        "__Host-cicek_rt=current",
        "cicek_all_rt=current", // the removed combined portal's name grants nothing either
        "__Host-cicek_all_rt=current",
      ]) {
        const response = proxy(request(path, { cookie }));
        expect(response.status, `${portal} ${path} ${cookie}`).toBe(307);
        expect(response.headers.get("location")).toContain("/login?next=");
      }
      expect(continues(proxy(request(path, { cookie: `cicek_${portal}_rt=current` }))), `${portal} own`).toBe(
        true,
      );
    }
  });

  it("answers percent-encoded and traversal BFF paths with 404", async () => {
    const { proxy } = await proxyFor("customer");
    for (const path of ["/api/bff/v1/%6de", "/api/bff/v1/me%2F..%2Fadmin", "/api/bff/v1/%2e%2e/me"]) {
      expect(proxy(request(path)).status, path).toBe(404);
    }
  });

  it("lets a served public page through without a cookie", async () => {
    const { proxy } = await proxyFor("customer");
    for (const path of ["/", "/products", "/shops/rose", "/login", "/register"]) {
      expect(continues(proxy(request(path))), path).toBe(true);
    }
  });

  it("sends the seller and administrator portals from / to their own home", async () => {
    for (const [portal, home] of [
      ["seller", "/seller"],
      ["admin", "/admin"],
    ] as const) {
      const { proxy } = await proxyFor(portal);
      const response = proxy(request("/"));
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(`http://localhost:3000${home}`);
    }
  });

  it("never derives the portal or a redirect target from Host, X-Forwarded-Host, X-Portal, cookies or the query", async () => {
    const spoof = {
      "x-forwarded-host": "admin.localhost:3000",
      "x-forwarded-proto": "https",
      "x-portal": "admin",
      "x-original-url": "/admin",
      forwarded: "host=admin.localhost",
    };
    const customer = await proxyFor("customer");
    const response = customer.proxy(
      request("/admin?portal=admin", {
        base: "http://admin.localhost:3000",
        headers: spoof,
        cookie: "portal=admin; cicek_customer_rt=current",
      }),
    );
    expect(response.status).toBe(404);

    // A redirect is built on APP_ORIGIN, not on the Host the client used.
    const seller = await proxyFor("seller");
    const redirected = seller.proxy(
      request("/", { base: "http://evil.example", headers: { host: "evil.example" } }),
    );
    expect(redirected.headers.get("location")).toBe("http://localhost:3000/seller");
    const login = seller.proxy(
      request("/seller", { base: "http://evil.example", headers: { "x-forwarded-host": "evil.example" } }),
    );
    expect(login.headers.get("location")).toBe("http://localhost:3000/login?next=%2Fseller");
  });

  it("serves no page to a POST (a Server Action) and no foreign handler or BFF operation", async () => {
    const { proxy } = await proxyFor("seller");
    const action = proxy(
      request("/seller", {
        method: "POST",
        headers: { "next-action": "abc" },
        cookie: "cicek_seller_rt=current",
      }),
    );
    expect(action.status).toBe(404);
    expect(continues(proxy(request("/api/auth/register", { method: "POST" })))).toBe(true); // served here
    const admin = await proxyFor("admin");
    expect(admin.proxy(request("/api/auth/register", { method: "POST" })).status).toBe(404); // no admin registration
    expect(admin.proxy(request("/api/bff/v1/cart", { cookie: "cicek_admin_rt=current" })).status).toBe(404);
  });

  it("answers RSC and prefetch requests exactly like the document request", async () => {
    const customer = await proxyFor("customer");
    const rsc = { rsc: "1", "next-router-prefetch": "1", "next-router-state-tree": "x", purpose: "prefetch" };
    expect(
      customer.proxy(request("/admin?_rsc=abc", { headers: rsc, cookie: "cicek_customer_rt=current" }))
        .status,
    ).toBe(404);
    expect(
      continues(
        customer.proxy(request("/account?_rsc=abc", { headers: rsc, cookie: "cicek_customer_rt=current" })),
      ),
    ).toBe(true);
    const admin = await proxyFor("admin");
    expect(
      admin.proxy(request("/account?_rsc=abc", { headers: rsc, cookie: "cicek_admin_rt=current" })).status,
    ).toBe(404);
  });

  it("fails closed when the configuration is invalid", async () => {
    vi.resetModules();
    vi.stubEnv("API_BASE_URL", "http://api.invalid");
    vi.stubEnv("APP_ORIGIN", "http://localhost:3000");
    vi.stubEnv("CICEK_ENVIRONMENT", "development");
    vi.stubEnv("COOKIE_SECURE", "false");
    vi.stubEnv("PORTAL", "");
    const { proxy } = await import("./proxy");
    expect(() => proxy(request("/admin"))).toThrow(/PORTAL \(required/);
  });

  it("matches everything except Next.js's own /_next/ resources", async () => {
    const { config } = await proxyFor("customer");
    expect(config.matcher).toHaveLength(1);
    const matcher = new RegExp(`^${config.matcher[0]}$`);
    for (const path of [
      "/",
      "/admin",
      "/api/bff/v1/me",
      "/media/x",
      "/favicon.ico",
      "/_nextx/y",
      "/x/_next/static/a",
    ]) {
      expect(matcher.test(path), path).toBe(true);
    }
    for (const path of [
      "/_next/static/chunks/a.js",
      "/_next/image",
      "/_next/data/x.json",
      "/_next/webpack-hmr",
    ]) {
      expect(matcher.test(path), path).toBe(false);
    }
  });
});

describe("X-Robots-Tag (crawler signal, not an access control)", () => {
  const TAG = "noindex, nofollow";

  it.each(["seller", "admin"] as const)(
    "is set on every kind of %s-portal response: served, redirected to login, redirected home, not found",
    async (portal) => {
      const { proxy } = await proxyFor(portal);
      const home = portal === "seller" ? "/seller" : "/admin";
      const cookie = `cicek_${portal}_rt=current`;

      const served = proxy(request(home, { cookie }));
      expect(continues(served)).toBe(true);
      expect(served.headers.get("x-robots-tag")).toBe(TAG);

      const login = proxy(request("/login"));
      expect(continues(login)).toBe(true);
      expect(login.headers.get("x-robots-tag")).toBe(TAG);

      const toLogin = proxy(request(home)); // anonymous visitor of a private page
      expect(toLogin.status).toBe(307);
      expect(toLogin.headers.get("x-robots-tag")).toBe(TAG);

      const toHome = proxy(request("/")); // the portal root redirects to its home
      expect(toHome.status).toBe(307);
      expect(toHome.headers.get("x-robots-tag")).toBe(TAG);

      const notFound = proxy(request("/products", { cookie }));
      expect(notFound.status).toBe(404);
      expect(notFound.headers.get("x-robots-tag")).toBe(TAG);
      expect(notFound.headers.get("cache-control")).toBe("no-store"); // the header never replaces other policy
    },
  );

  it("is never set on the storefront (its public pages stay indexable)", async () => {
    const { proxy } = await proxyFor("customer");
    for (const path of ["/", "/products", "/shops/rose", "/login", "/nope"]) {
      expect(proxy(request(path)).headers.get("x-robots-tag"), path).toBeNull();
    }
    expect(proxy(request("/account")).headers.get("x-robots-tag")).toBeNull(); // the page metadata handles private pages
  });

  it("does not make the crawler paths reachable: robots.txt, sitemap and favicon stay 404 in every portal", async () => {
    for (const portal of ["customer", "seller", "admin"] as const) {
      const { proxy } = await proxyFor(portal);
      for (const path of ["/robots.txt", "/sitemap.xml", "/favicon.ico"]) {
        expect(proxy(request(path)).status, `${portal} ${path}`).toBe(404);
      }
    }
  });
});
