import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { EXTERNAL_STACK } from "./portals";

// Configuration validation in the real, built server (`next start`). Verified for Next 16.4.6: production does not run
// instrumentation.ts when the process starts but when it prepares to handle its FIRST REQUEST, and a failure is
// remembered, so every request fails (500) and nothing of the application is ever served: the process stays up but
// can never become ready (a readiness probe or health check fails). A process exit at boot needs a container
// entrypoint, which belongs to the container milestone (M5). A valid control run proves the harness can tell them apart.
// These tests need the local production build, so they are not registered when the suite targets an external stack
// (E2E_EXTERNAL_STACK, as in the Compose job, which has no local build). That is suite separation, not a skip: against the
// local build they always run, and without a build they FAIL (the server cannot start) instead of being skipped.
const CONFIGURATION_VARIABLES = [
  "PORTAL",
  "CICEK_ENVIRONMENT",
  "APP_ORIGIN",
  "API_BASE_URL",
  "COOKIE_SECURE",
  "TRUSTED_PROXY_HOPS",
  "CUSTOMER_PORTAL_ORIGIN",
  "SELLER_PORTAL_ORIGIN",
  "ADMIN_PORTAL_ORIGIN",
];

/** A free port per server, so a stale process or another service can never answer for the one under test. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function withServer(
  configuration: Record<string, string>,
  check: (server: {
    status: () => Promise<number>;
    request: (
      pathname: string,
      init?: RequestInit,
    ) => Promise<{ status: number; location: string | null; body: string; headers: Headers }>;
    output: () => string;
  }) => Promise<void>,
) {
  const port = String(await freePort());
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    PORT: port,
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  // Blank (not delete) every setting: Next fills a variable that is absent from the environment from .env.local.
  for (const name of CONFIGURATION_VARIABLES) env[name] = "";
  // These two reject an empty value, so they get explicit valid defaults (the secure choice, and "no proxy").
  Object.assign(env, {
    API_BASE_URL: "http://localhost:5080",
    COOKIE_SECURE: "true",
    TRUSTED_PROXY_HOPS: "0",
    ...configuration,
  });

  const next = path.join(process.cwd(), "..", "..", "node_modules", "next", "dist", "bin", "next");
  const child = spawn(process.execPath, [next, "start", "--port", port], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));
  let hasExited = false;
  const exited = new Promise<void>((resolve) =>
    child.on("exit", () => {
      hasExited = true;
      resolve();
    }),
  );

  const request = async (pathname: string, init: RequestInit = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      ...init,
    });
    return {
      status: response.status,
      location: response.headers.get("location"),
      body: await response.text(),
      headers: response.headers,
    };
  };
  const status = async () => (await request("/login")).status;
  try {
    // Wait (condition-based, no fixed sleep) until the server answers at all.
    await expect
      .poll(
        async () => {
          if (hasExited) throw new Error(`the server exited before answering:\n${output}`);
          return status().catch(() => 0);
        },
        { timeout: 60_000, intervals: [250] },
      )
      .toBeGreaterThan(0);
    await check({ status, request, output: () => output });
  } finally {
    // Bounded cleanup: ask politely, then force, and never wait forever for the child to go away.
    child.kill();
    const forced = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 15_000).unref())]);
    clearTimeout(forced);
  }
}

const invalidConfigurations: { name: string; configuration: Record<string, string>; expected: string }[] = [
  {
    name: "PORTAL is missing",
    configuration: { CICEK_ENVIRONMENT: "development", APP_ORIGIN: "http://localhost:3000" },
    expected: "PORTAL (required",
  },
  {
    name: "PORTAL is unknown",
    configuration: {
      PORTAL: "storefront",
      CICEK_ENVIRONMENT: "development",
      APP_ORIGIN: "http://localhost:3000",
    },
    expected: "PORTAL (required",
  },
  {
    // The combined portal was removed: it is an unknown value in every environment, development included.
    name: "PORTAL=all is requested in development",
    configuration: { PORTAL: "all", CICEK_ENVIRONMENT: "development", APP_ORIGIN: "http://localhost:3000" },
    expected: "PORTAL (required",
  },
  {
    name: "PORTAL=all is requested in production",
    configuration: { PORTAL: "all", APP_ORIGIN: "https://cicek.example" },
    expected: "PORTAL (required",
  },
  {
    name: "production uses an http origin",
    configuration: { PORTAL: "customer", APP_ORIGIN: "http://cicek.example" },
    expected: "APP_ORIGIN (must use https",
  },
  {
    name: "production disables secure cookies",
    configuration: { PORTAL: "customer", APP_ORIGIN: "https://cicek.example", COOKIE_SECURE: "false" },
    expected: "COOKIE_SECURE (false is permitted only",
  },
  {
    name: "the origin carries credentials",
    configuration: { PORTAL: "customer", APP_ORIGIN: "https://user:topsecret@cicek.example" },
    expected: "must not contain credentials",
  },
];

if (!EXTERNAL_STACK) {
  for (const scenario of invalidConfigurations) {
    test(`the server never serves the application when ${scenario.name}`, async () => {
      test.setTimeout(120_000);
      await withServer(scenario.configuration, async (server) => {
        expect(await server.status()).toBeGreaterThanOrEqual(500);
        expect(await server.status()).toBeGreaterThanOrEqual(500); // the failure is remembered, not retried into success
        await expect.poll(() => server.output(), { timeout: 10_000 }).toContain(scenario.expected);
        // No configured value (credentials, origin host, API address) reaches the logs or a response body.
        const secrets = ["topsecret", "cicek.example", "localhost:5080"];
        for (const secret of secrets) expect(server.output()).not.toContain(secret);
        for (const secret of secrets) expect((await server.request("/login")).body).not.toContain(secret);
      });
    });
  }

  // Measured boundary of the fail-closed behaviour (Next 16.4.6, `next start`): every application page and route
  // handler fails, including the authentication, BFF and media endpoints and the proxy's anonymous redirect. Static
  // framework assets (public bundles, no application code) are the one thing measured to answer; that is recorded
  // here on purpose, and isolating it is a later (M5) decision, not claimed as done. Not measured: /_next/image, public files.
  test("an invalid configuration fails pages, auth, BFF, media and proxy paths; only static assets answer", async () => {
    test.setTimeout(120_000);
    const json = { "content-type": "application/json", origin: "http://localhost:3000" };
    const missingPortal = invalidConfigurations.find((scenario) => scenario.name === "PORTAL is missing");
    expect(missingPortal).toBeDefined();
    await withServer(missingPortal?.configuration ?? {}, async (server) => {
      const failing: [string, RequestInit][] = [
        ["/", {}],
        ["/login", {}],
        ["/account", { headers: { cookie: "cicek_customer_rt=x" } }], // passes the proxy, then reaches the page
        ["/api/auth/login", { method: "POST", headers: json, body: "{}" }],
        ["/api/auth/register", { method: "POST", headers: json, body: "{}" }],
        ["/api/auth/refresh", { method: "POST", headers: json, body: "{}" }],
        ["/api/auth/logout", { method: "POST", headers: json, body: "{}" }],
        ["/api/bff/v1/products", {}],
        ["/media/00000000-0000-0000-0000-000000000000", {}],
        ["/media/not-a-guid", {}], // configuration is validated before the id is even looked at
      ];
      for (const [pathname, init] of failing) {
        const response = await server.request(pathname, init);
        expect(response.status, pathname).toBeGreaterThanOrEqual(500);
        expect(response.body, pathname).not.toContain("<h1");
      }

      // Measured in CI: the proxy's anonymous redirect is not answered either; instrumentation runs before it.
      const anonymous = await server.request("/account");
      expect(anonymous.status).toBeGreaterThanOrEqual(500);
      expect(anonymous.location).toBeNull();

      const chunks = path.join(process.cwd(), ".next", "static", "chunks");
      const asset = readdirSync(chunks).find((name) => name.endsWith(".js"));
      expect(asset, "a built static chunk").toBeTruthy();
      expect((await server.request(`/_next/static/chunks/${asset}`)).status).toBe(200);
    });
  });

  test("the same harness serves the application for a valid portal configuration", async () => {
    test.setTimeout(120_000);
    await withServer(
      { PORTAL: "customer", CICEK_ENVIRONMENT: "development", APP_ORIGIN: "http://localhost:3000" },
      async (server) => {
        expect(await server.status()).toBe(200);
        expect(server.output()).not.toContain("Invalid storefront server configuration");
      },
    );
  });

  // ---- Portal isolation (M2) in the real, built server: one `next start` per portal --------------------------------
  // The API is a local counting stand-in, so "never reaches the API" is observed, not assumed. Page checks avoid routes
  // that fetch catalog data on the server (they need a real API); what is asserted here is routing, redirects, the BFF
  // allow-list and the shared framework resources. Strict isolation of the shared build's static bundles is NOT claimed.
  // Session cookies are named per portal (cicek_<portal>_at / _rt); a cookie of another portal or a legacy one grants nothing.
  const SESSIONS = {
    // Distinct token values per portal, so a test can tell whose session a request or a revocation carried.
    customer: "cicek_customer_rt=customer-rt; cicek_customer_at=customer-at",
    seller: "cicek_seller_rt=seller-rt; cicek_seller_at=seller-at",
    admin: "cicek_admin_rt=admin-rt; cicek_admin_at=admin-at",
  } as const;
  // What the stand-in API reports as the signed-in user, so the BFF's /v1/me admission check sees an identity the portal admits.
  const ROLES = { customer: ["Customer"], seller: ["Customer"], admin: ["Administrator"] } as const;
  const portalEnvironment = {
    customer: {
      PORTAL: "customer",
      APP_ORIGIN: "http://localhost:3000",
      CUSTOMER_PORTAL_ORIGIN: "http://localhost:3000",
      SELLER_PORTAL_ORIGIN: "http://seller.localhost:3001",
      ADMIN_PORTAL_ORIGIN: "http://admin.localhost:3002",
    },
    seller: {
      PORTAL: "seller",
      APP_ORIGIN: "http://seller.localhost:3001",
      CUSTOMER_PORTAL_ORIGIN: "http://localhost:3000",
      SELLER_PORTAL_ORIGIN: "http://seller.localhost:3001",
      ADMIN_PORTAL_ORIGIN: "http://admin.localhost:3002",
    },
    admin: {
      PORTAL: "admin",
      APP_ORIGIN: "http://admin.localhost:3002",
      CUSTOMER_PORTAL_ORIGIN: "http://localhost:3000",
      SELLER_PORTAL_ORIGIN: "http://seller.localhost:3001",
      ADMIN_PORTAL_ORIGIN: "http://admin.localhost:3002",
    },
  } as const;

  interface StandInApi {
    requests: string[];
    /** Every request the stand-in saw, with the bearer token and the body it carried. */
    calls: { url: string; authorization: string | null; body: string }[];
    /** The roles the stand-in reports for the user in its login answer. */
    loginRoles: { current: readonly string[] };
    url: string;
  }

  async function withCountingApi(
    portal: keyof typeof portalEnvironment,
    check: (
      server: Parameters<Parameters<typeof withServer>[1]>[0],
      api: StandInApi,
      headers: Record<string, string>,
    ) => Promise<void>,
  ) {
    const requests: string[] = [];
    const calls: StandInApi["calls"] = [];
    const loginRoles = { current: ROLES[portal] as readonly string[] };
    const api = createHttpServer((incoming, outgoing) => {
      requests.push(`${incoming.method} ${incoming.url}`);
      const call = {
        url: incoming.url ?? "",
        authorization: incoming.headers.authorization ?? null,
        body: "",
      };
      calls.push(call);
      incoming.on("data", (chunk: Buffer) => (call.body += chunk.toString()));
      if (incoming.url === "/api/v1/auth/logout")
        return void incoming.on("end", () => outgoing.writeHead(204).end());
      if (incoming.url === "/api/v1/auth/login") {
        const expires = new Date(Date.now() + 600_000).toISOString();
        return void outgoing.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            accessToken: "zzaccess",
            accessTokenExpiresAt: expires,
            refreshToken: "zzrefresh",
            refreshTokenExpiresAt: expires,
            user: { id: "u", email: "u@example.test", roles: loginRoles.current, permissions: [] },
          }),
        );
      }
      const body =
        incoming.url === "/api/v1/me"
          ? JSON.stringify({ id: "u", roles: ROLES[portal], permissions: [] })
          : "{}";
      outgoing.writeHead(200, { "content-type": "application/json" }).end(body);
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    try {
      const apiPort = (api.address() as AddressInfo).port;
      const environment = portalEnvironment[portal];
      await withServer(
        {
          ...environment,
          CICEK_ENVIRONMENT: "development",
          COOKIE_SECURE: "false",
          API_BASE_URL: `http://127.0.0.1:${apiPort}`,
        },
        (server) =>
          check(
            server,
            { requests, calls, loginRoles, url: `http://127.0.0.1:${apiPort}` },
            { origin: environment.APP_ORIGIN, "content-type": "application/json" },
          ),
      );
    } finally {
      await new Promise<void>((resolve) => api.close(() => resolve()));
    }
  }

  // The proxy answers first (it applies the same allow-list to the raw path), so a denied BFF request gets its bare 404.
  const denied = (body: string) => expect(body).toBe("Not Found");

  test("the customer portal serves customer pages and nothing of the seller or administrator portals", async () => {
    test.setTimeout(120_000);
    await withCountingApi("customer", async (server, api, json) => {
      expect((await server.request("/login")).status).toBe(200);
      expect((await server.request("/register")).status).toBe(200);
      const anonymous = await server.request("/account");
      expect(anonymous.status).toBe(307);
      expect(anonymous.location).toBe("http://localhost:3000/login?next=%2Faccount");

      // Foreign and unknown routes are 404 before any login redirect, with or without a session, whatever the Host.
      const spoof = { "x-forwarded-host": "admin.localhost:3002", "x-portal": "admin" };
      for (const pathname of [
        "/admin",
        "/admin/users",
        "/seller",
        "/seller/shops/x",
        "/nope",
        "/%61dmin",
        "/ADMIN",
      ]) {
        for (const headers of [
          {},
          { cookie: SESSIONS.customer },
          { cookie: SESSIONS.customer, ...spoof },
        ] as Record<string, string>[]) {
          const response = await server.request(pathname, { headers });
          expect(response.status, `${pathname} ${JSON.stringify(headers)}`).toBe(404);
          expect(response.location).toBeNull();
          expect(response.headers.get("set-cookie")).toBeNull();
        }
      }
      // RSC / prefetch requests and Server Action posts are decided exactly like the document request.
      const rsc = { rsc: "1", "next-router-prefetch": "1", cookie: SESSIONS.customer };
      expect((await server.request("/admin?_rsc=abc", { headers: rsc })).status).toBe(404);
      expect((await server.request("/seller?_rsc=abc", { headers: rsc })).status).toBe(404);
      // The cross-portal links come from the configured origins, never from the request.
      const page = await server.request("/login", { headers: { "x-forwarded-host": "evil.example" } });
      expect(page.body).toContain('href="http://seller.localhost:3001/seller"');
      expect(page.body).not.toContain("evil.example");

      // BFF: allowed reaches the API, foreign never does.
      expect(
        (await server.request("/api/bff/v1/me", { headers: { cookie: SESSIONS.customer } })).status,
      ).toBe(200);
      expect(api.requests).toEqual(["GET /api/v1/me"]);
      for (const [method, pathname] of [
        ["GET", "/api/bff/v1/admin/overview"],
        ["GET", "/api/bff/v1/admin/system/status"],
        ["POST", "/api/bff/v1/admin/shops/3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69/approve"],
        ["GET", "/api/bff/v1/my/shops"],
        ["POST", "/api/bff/v1/shops"],
        ["GET", "/api/bff/v1/Admin/overview"],
        ["GET", "/api/bff/v1/me/../admin/overview"],
        ["GET", "/api/bff/v1/%61dmin/overview"],
        ["POST", "/api/bff/v1/me"],
        ["PATCH", "/api/bff/v1/cart"],
      ] as const) {
        const response = await server.request(pathname, {
          method,
          headers: { ...json, cookie: SESSIONS.customer },
        });
        expect(response.status, `${method} ${pathname}`).toBe(404);
        expect(response.headers.get("set-cookie")).toBeNull();
        denied(response.body);
      }
      expect(api.requests).toEqual(["GET /api/v1/me"]);
    });
  });

  test("the seller portal serves seller pages only, sends / to the seller home and forwards seller operations only", async () => {
    test.setTimeout(120_000);
    await withCountingApi("seller", async (server, api, json) => {
      const home = await server.request("/");
      expect(home.status).toBe(307);
      expect(home.location).toBe("http://seller.localhost:3001/seller");
      expect((await server.request("/login")).status).toBe(200);
      expect((await server.request("/register")).status).toBe(200);
      const anonymous = await server.request("/seller");
      expect(anonymous.status).toBe(307);
      expect(anonymous.location).toBe("http://seller.localhost:3001/login?next=%2Fseller");
      expect((await server.request("/seller", { headers: { cookie: SESSIONS.seller } })).status).toBe(200);

      for (const pathname of [
        "/products",
        "/shops",
        "/account",
        "/account/orders",
        "/cart",
        "/checkout",
        "/admin",
        "/admin/users",
        "/nope",
      ]) {
        for (const headers of [{}, { cookie: SESSIONS.seller }] as Record<string, string>[]) {
          const response = await server.request(pathname, { headers });
          expect(response.status, `${pathname} ${JSON.stringify(headers)}`).toBe(404);
          expect(response.location).toBeNull();
        }
      }
      // A served page answers an RSC request like the document request. (Next itself redirects an RSC request whose
      // `_rsc` hash does not match, hence the invented value gets a 307 to the same page, never a 404 or a login redirect.)
      const served = await server.request("/seller?_rsc=abc", {
        headers: { rsc: "1", cookie: SESSIONS.seller },
      });
      expect([200, 307]).toContain(served.status);
      expect(served.location ?? "").not.toContain("/login");
      expect(
        (await server.request("/account?_rsc=abc", { headers: { rsc: "1", cookie: SESSIONS.seller } }))
          .status,
      ).toBe(404);

      expect(
        (await server.request("/api/bff/v1/my/shops", { headers: { cookie: SESSIONS.seller } })).status,
      ).toBe(200);
      expect(api.requests).toEqual(["GET /api/v1/my/shops"]);
      for (const [method, pathname] of [
        ["GET", "/api/bff/v1/admin/overview"],
        ["POST", "/api/bff/v1/checkout"],
        ["GET", "/api/bff/v1/cart"],
        ["GET", "/api/bff/v1/me/orders"],
        ["GET", "/api/bff/v1/products"],
      ] as const) {
        const response = await server.request(pathname, {
          method,
          headers: { ...json, cookie: SESSIONS.seller },
        });
        expect(response.status, `${method} ${pathname}`).toBe(404);
        denied(response.body);
      }
      expect(api.requests).toEqual(["GET /api/v1/my/shops"]);
    });
  });

  test("the administrator portal serves administrator pages only, has no registration and forwards administrator operations only", async () => {
    test.setTimeout(120_000);
    await withCountingApi("admin", async (server, api, json) => {
      const home = await server.request("/");
      expect(home.status).toBe(307);
      expect(home.location).toBe("http://admin.localhost:3002/admin");
      expect((await server.request("/login")).status).toBe(200);
      expect((await server.request("/admin", { headers: { cookie: SESSIONS.admin } })).status).toBe(200);
      const anonymous = await server.request("/admin/users");
      expect(anonymous.status).toBe(307);
      expect(anonymous.location).toBe("http://admin.localhost:3002/login?next=%2Fadmin%2Fusers");

      for (const pathname of [
        "/register",
        "/seller",
        "/seller/shops/x",
        "/account",
        "/products",
        "/cart",
        "/nope",
      ]) {
        for (const headers of [{}, { cookie: SESSIONS.admin }] as Record<string, string>[]) {
          const response = await server.request(pathname, { headers });
          expect(response.status, `${pathname} ${JSON.stringify(headers)}`).toBe(404);
          expect(response.location).toBeNull();
        }
      }
      const registration = await server.request("/api/auth/register", {
        method: "POST",
        headers: json,
        body: "{}",
      });
      expect(registration.status).toBe(404);

      expect(
        (await server.request("/api/bff/v1/admin/overview", { headers: { cookie: SESSIONS.admin } })).status,
      ).toBe(200);
      // The read-only system status screen (M4.4) is the one further administrator operation the portal forwards.
      expect(
        (await server.request("/api/bff/v1/admin/system/status", { headers: { cookie: SESSIONS.admin } }))
          .status,
      ).toBe(200);
      expect(api.requests).toEqual(["GET /api/v1/admin/overview", "GET /api/v1/admin/system/status"]);
      for (const [method, pathname] of [
        ["GET", "/api/bff/v1/my/shops"],
        ["POST", "/api/bff/v1/checkout"],
        ["GET", "/api/bff/v1/categories"],
        ["POST", "/api/bff/v1/shops"],
      ] as const) {
        const response = await server.request(pathname, {
          method,
          headers: { ...json, cookie: SESSIONS.admin },
        });
        expect(response.status, `${method} ${pathname}`).toBe(404);
        denied(response.body);
      }
      expect(api.requests).toEqual(["GET /api/v1/admin/overview", "GET /api/v1/admin/system/status"]);
    });
  });

  // ---- Portal admission and session cookies (M3) in the real, built server ----------------------------------------------
  // Which identity each portal admits is decided from the roles in the API's own answer; the stand-in API answers the login
  // with the roles under test. A refused identity gets no cookie and its new session is revoked (the stand-in records it).
  const admissionCases = {
    customer: [
      [["Customer"], true],
      [["Administrator"], false],
      [["Support"], false],
    ],
    seller: [
      [["FloristOwner"], true],
      [["Finance"], false],
    ],
    admin: [
      [["Administrator"], true],
      [["Support"], true],
      [["Customer"], false],
      [["Finance"], false],
    ],
  } as const;
  for (const portal of ["customer", "seller", "admin"] as const) {
    test(`the ${portal} portal signs in the identities it admits and refuses the others`, async () => {
      test.setTimeout(120_000);
      await withCountingApi(portal, async (server, api, json) => {
        for (const [roles, admitted] of admissionCases[portal]) {
          const label = `${portal} ${roles.join("+")}`;
          api.requests.length = 0;
          api.calls.length = 0;
          api.loginRoles.current = roles;
          const response = await server.request("/api/auth/login", {
            method: "POST",
            headers: json,
            body: JSON.stringify({ email: "u@example.test", password: "Password-12345" }),
          });
          expect(response.body, label).not.toContain("zzaccess");
          expect(response.body, label).not.toContain("zzrefresh");
          const names = response.headers.getSetCookie().map((cookie) => cookie.split("=")[0]);
          if (admitted) {
            expect(response.status, label).toBe(200);
            // This portal's pair plus the eight dead names (pre-portal and the removed combined portal, both
            // cookie modes), and no cookie of any other portal.
            expect([...names].sort(), label).toEqual(
              [
                `cicek_${portal}_at`,
                `cicek_${portal}_rt`,
                "cicek_at",
                "cicek_rt",
                "__Host-cicek_at",
                "__Host-cicek_rt",
                "cicek_all_at",
                "cicek_all_rt",
                "__Host-cicek_all_at",
                "__Host-cicek_all_rt",
              ].sort(),
            );
            // The portal comes from this deployment's configuration, never from the browser's request body.
            expect(JSON.parse(api.calls[0]!.body), label).toMatchObject({ portal });
            expect(api.requests, label).toEqual(["POST /api/v1/auth/login"]);
          } else {
            // The stand-in API admits everyone, so a refusal here is the BFF's defense in depth disagreeing with the API:
            // a deployment fault (503), never a wrong-password answer, and no cookie is set.
            expect(response.status, label).toBe(503);
            expect(names, label).toEqual([]);
            expect(JSON.parse(response.body), label).toMatchObject({ code: "auth.portal_policy_mismatch" });
            expect(api.requests, label).toEqual(["POST /api/v1/auth/login", "POST /api/v1/auth/logout"]);
            // The session that was just created is the one revoked.
            expect(JSON.parse(api.calls[1]!.body), label).toEqual({ refreshToken: "zzrefresh" });
          }
        }
      });
    });
  }

  test("a session cookie of another portal or a legacy cookie opens nothing in any portal", async () => {
    test.setTimeout(120_000);
    for (const [portal, page] of [
      ["customer", "/account"],
      ["seller", "/seller"],
      ["admin", "/admin"],
    ] as const) {
      await withCountingApi(portal, async (server, api) => {
        const foreign = Object.entries(SESSIONS)
          .filter(([other]) => other !== portal)
          .map(([, cookie]) => cookie);
        for (const cookie of [...foreign, "cicek_rt=current; cicek_at=token", "__Host-cicek_rt=current"]) {
          const response = await server.request(page, { headers: { cookie } });
          expect(response.status, `${portal} ${cookie}`).toBe(307);
          expect(response.location).toContain("/login?next=");
        }
        // No cookie of this portal: the request must reach the API without any bearer token.
        api.calls.length = 0;
        const legacyAndForeign = [...foreign, "cicek_rt=legacy-rt; cicek_at=legacy-at"].join("; ");
        await server.request("/api/bff/v1/me", { headers: { cookie: legacyAndForeign } });
        expect(api.calls.map((call) => call.url)).toEqual(["/api/v1/me"]);
        expect(api.calls.every((call) => call.authorization === null)).toBe(true);
      });
    }
  });

  test("signing out clears this portal's cookies only and expires the legacy names", async () => {
    test.setTimeout(120_000);
    await withCountingApi("seller", async (server, api, json) => {
      const response = await server.request("/api/auth/logout", {
        method: "POST",
        headers: { ...json, cookie: `${SESSIONS.seller}; ${SESSIONS.admin}` },
      });
      expect(response.status).toBe(204);
      const names = response.headers.getSetCookie().map((cookie) => cookie.split("=")[0]);
      expect(names).toEqual(
        expect.arrayContaining([
          "cicek_seller_at",
          "cicek_seller_rt",
          "cicek_rt",
          "cicek_at",
          "cicek_all_at",
          "cicek_all_rt",
        ]),
      );
      expect(names).not.toContain("cicek_admin_rt");
      expect(names).not.toContain("cicek_admin_at");
      expect(api.requests).toEqual(["POST /api/v1/auth/logout"]);
      // Only the seller's own session family is revoked; the administrator session in the same browser is not touched.
      expect(JSON.parse(api.calls[0]!.body)).toEqual({ refreshToken: "seller-rt" });
    });
  });

  // Measured boundary of the shared build (Next 16.4.6, `next start`): framework resources under /_next/ are not subject to
  // the proxy. The static chunks are one build shared by all portals, so a seller or customer deployment still serves the
  // administrator screens' client code as public, secret-free bundles. That is recorded here, not hidden; strict isolation
  // needs separate builds (an optional M5 architecture decision). Server-side data stays behind the API's authorization.
  test("framework resources under /_next/ stay reachable in every portal, without secrets, and /_next/image fetches nothing", async () => {
    test.setTimeout(120_000);
    await withCountingApi("customer", async (server, api) => {
      const chunks = path.join(process.cwd(), ".next", "static", "chunks");
      const assets = readdirSync(chunks).filter((name) => name.endsWith(".js"));
      expect(assets.length).toBeGreaterThan(0);
      for (const asset of assets) {
        const response = await server.request(`/_next/static/chunks/${asset}`);
        expect(response.status, asset).toBe(200);
        expect(response.body).not.toMatch(
          /Bearer\s+[A-Za-z0-9._-]{20,}|API_BASE_URL|COOKIE_SECURE|TRUSTED_PROXY_HOPS/,
        );
      }
      // Source maps are not shipped, and none is served for a chunk.
      const everything = readdirSync(path.join(process.cwd(), ".next", "static"), { recursive: true }).map(
        String,
      );
      expect(everything.filter((name) => name.endsWith(".map"))).toEqual([]);
      expect((await server.request(`/_next/static/chunks/${assets[0]}.map`)).status).toBe(404);
      // The private API address never reaches a public bundle, and no cookie value reaches a document or an RSC payload.
      for (const asset of assets) {
        expect((await server.request(`/_next/static/chunks/${asset}`)).body, asset).not.toContain(api.url);
      }
      const secrets = { cookie: "cicek_customer_rt=zzrefreshsecret; cicek_customer_at=zzaccesssecret" };
      for (const headers of [secrets, { ...secrets, rsc: "1" }]) {
        const document = await server.request("/login", { headers });
        // Next itself answers an RSC request without its router hash with a redirect; only the document must be 200.
        expect("rsc" in headers ? [200, 307] : [200]).toContain(document.status);
        for (const forbidden of [api.url, "zzrefreshsecret", "zzaccesssecret", "API_BASE_URL"]) {
          expect(document.body).not.toContain(forbidden);
        }
      }
      const image = await server.request("/_next/image?url=%2Fnothing.png&w=64&q=75");
      expect(image.status).not.toBe(200);
      // The optimizer is an unused framework endpoint (the application renders plain <img>): it must not turn an
      // application page into an "image" either.
      const page = await server.request("/_next/image?url=%2Flogin&w=64&q=75");
      expect(page.status).not.toBe(200);
      expect(page.body).not.toContain("<html");
      const remote = await server.request("/_next/image?url=http%3A%2F%2F127.0.0.1%3A1%2Fx.png&w=64&q=75");
      expect(remote.status).not.toBe(200);
      expect(api.requests).toEqual([]);
    });
  });
}

// Runs against the storefront alone (no API needed for navigation, validation and guards).
test("home page renders the shell and navigates to sign in", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.getByRole("navigation", { name: "Main menu" }).getByRole("link", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/login$/);
});

test("private pages redirect anonymous visitors to sign in", async ({ page }) => {
  for (const path of ["/account", "/cart"]) {
    await page.goto(path);
    await expect(page).toHaveURL(new RegExp(`/login\\?next=${encodeURIComponent(path)}$`));
  }
  // The customer portal does not serve the florist or administrator pages at all: a plain 404, not a sign-in redirect
  // (the sign-in redirect of those pages is checked on their own portals in portals.spec.ts).
  for (const path of ["/seller", "/admin"]) {
    expect((await page.goto(path))?.status(), path).toBe(404);
  }
});

test("registration form validates on the client", async ({ page }) => {
  await page.goto("/register");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByLabel(/Email/)).toHaveAttribute("aria-invalid", "true");
});

test("the market default language is Azerbaijani and users can switch language", async ({ browser }) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "az");
  await expect(
    page.getByRole("navigation", { name: "Əsas menyu" }).getByRole("link", { name: "Daxil ol" }),
  ).toBeVisible();

  await page.getByLabel("Dil").selectOption("en");
  await expect(
    page.getByRole("navigation", { name: "Main menu" }).getByRole("link", { name: "Sign in" }),
  ).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await context.close();
});
