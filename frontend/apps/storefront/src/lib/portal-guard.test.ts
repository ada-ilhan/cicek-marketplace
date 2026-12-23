// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Portal = "customer" | "seller" | "admin" | "all";

const GUID = "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69";
let upstreamCalls = 0;

async function guardFor(portal: Portal) {
  vi.resetModules();
  vi.stubEnv("API_BASE_URL", "http://api.invalid");
  vi.stubEnv("APP_ORIGIN", "http://localhost:3000");
  vi.stubEnv("PORTAL", portal);
  vi.stubEnv("CICEK_ENVIRONMENT", "development");
  vi.stubEnv("COOKIE_SECURE", "false");
  return { ...(await import("./portal-guard")), ...(await import("./portal-page-guard")) };
}

beforeEach(() => {
  upstreamCalls = 0;
  vi.stubGlobal("fetch", async () => {
    upstreamCalls += 1;
    return new Response("bytes", { status: 200, headers: { "content-type": "image/png" } });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** The framework's not-found signal (what notFound() throws), as opposed to any other failure. */
function expectNotFound(render: () => unknown): void {
  let thrown: unknown;
  try {
    render();
  } catch (error) {
    thrown = error;
  }
  expect(
    `${(thrown as Error | undefined)?.message} ${(thrown as { digest?: string } | undefined)?.digest}`,
  ).toMatch(/NOT_FOUND|;404/);
}

/** Async variant for server components: the rejection must be the not-found signal, not any other failure. */
async function expectNotFoundAsync(render: () => Promise<unknown>): Promise<void> {
  let thrown: unknown;
  try {
    await render();
  } catch (error) {
    thrown = error;
  }
  expect(
    `${(thrown as Error | undefined)?.message} ${(thrown as { digest?: string } | undefined)?.digest}`,
  ).toMatch(/NOT_FOUND|;404/);
}

describe("requirePortal (page layouts)", () => {
  it.each([
    ["customer", "customer", true],
    ["customer", "seller", false],
    ["customer", "admin", false],
    ["seller", "seller", true],
    ["seller", "customer", false],
    ["seller", "admin", false],
    ["admin", "admin", true],
    ["admin", "customer", false],
    ["admin", "seller", false],
    ["all", "customer", true],
    ["all", "seller", true],
    ["all", "admin", true],
  ] as const)("portal %s rendering a %s page: served=%s", async (portal, family, served) => {
    const { requirePortal } = await guardFor(portal);
    if (served) expect(() => requirePortal(family)).not.toThrow();
    else expectNotFound(() => requirePortal(family));
  });
});

describe("every page family guards itself", () => {
  const families = [
    ["account", "customer"],
    ["products", "customer"],
    ["shops", "customer"],
    ["cart", "customer"],
    ["checkout", "customer"],
    ["seller", "seller"],
    ["admin", "admin"],
  ] as const;

  it.each(families)("the %s layout renders only for the %s portal (and all)", async (folder, owner) => {
    for (const portal of ["customer", "seller", "admin", "all"] as const) {
      await guardFor(portal);
      const { default: Layout } = await import(`@/app/${folder}/layout`);
      const rendered = () => Layout({ children: null });
      if (portal === owner || portal === "all") expect(rendered).not.toThrow();
      else expectNotFound(rendered);
    }
  });

  it("the customer home page is not rendered for the seller or administrator portal", async () => {
    for (const portal of ["seller", "admin"] as const) {
      await guardFor(portal);
      const { default: HomePage } = await import("@/app/page");
      await expectNotFoundAsync(() => HomePage());
    }
  });

  it("the register page is not rendered for the administrator portal", async () => {
    await guardFor("admin");
    const { default: RegisterPage } = await import("@/app/register/page");
    await expectNotFoundAsync(() => RegisterPage());
  });
});

describe("foreignRouteResponse (route handlers)", () => {
  const request = (method: string, path: string) =>
    new NextRequest(`http://localhost:3000${path}`, { method, headers: { origin: "http://localhost:3000" } });

  it("returns a bare, uncacheable 404 for a route the portal does not serve and null for one it does", async () => {
    const admin = await guardFor("admin");
    const refused = admin.foreignRouteResponse(request("POST", "/api/auth/register"));
    expect(refused?.status).toBe(404);
    expect(refused?.headers.get("cache-control")).toBe("no-store");
    expect(refused?.headers.getSetCookie()).toEqual([]);
    expect(await refused?.text()).toBe("Not Found");
    expect(admin.foreignRouteResponse(request("POST", "/api/auth/login"))).toBeNull();

    const customer = await guardFor("customer");
    expect(customer.foreignRouteResponse(request("POST", "/api/auth/register"))).toBeNull();
  });

  it("decides from the configured portal and the request's own method and path only", async () => {
    const customer = await guardFor("customer");
    const spoofed = new NextRequest("http://admin.localhost:3000/api/auth/register", {
      method: "POST",
      headers: {
        "x-portal": "admin",
        "x-forwarded-host": "admin.localhost",
        "x-http-method-override": "GET",
      },
    });
    expect(customer.foreignRouteResponse(spoofed)).toBeNull(); // still the customer portal, still POST
  });
});

describe("route handlers repeat the portal check themselves", () => {
  it("register answers 404 on the administrator portal before any validation, CSRF check or API call", async () => {
    await guardFor("admin");
    const { POST } = await import("@/app/api/auth/register/route");
    const response = await POST(
      new NextRequest("http://localhost:3000/api/auth/register", {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify({ email: "a@example.com", password: "x" }),
      }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(upstreamCalls).toBe(0);
  });

  it("register reaches the CSRF check on a portal that serves it", async () => {
    await guardFor("seller");
    const { POST } = await import("@/app/api/auth/register/route");
    const response = await POST(
      new NextRequest("http://localhost:3000/api/auth/register", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(response.status).toBe(403);
    expect(upstreamCalls).toBe(0);
  });

  it("serves media on every portal and still validates the identifier", async () => {
    for (const portal of ["customer", "seller", "admin", "all"] as const) {
      await guardFor(portal);
      const { GET } = await import("@/app/media/[id]/route");
      const ok = await GET(new NextRequest(`http://localhost:3000/media/${GUID}`), {
        params: Promise.resolve({ id: GUID }),
      });
      expect(ok.status, portal).toBe(200);
      const bad = await GET(new NextRequest("http://localhost:3000/media/not-a-guid"), {
        params: Promise.resolve({ id: "not-a-guid" }),
      });
      expect(bad.status, portal).toBe(404);
    }
  });
});
