// @vitest-environment node
import { describe, expect, it } from "vitest";
import { decideRoute, isBffOperationAllowed, portalHome, type RouteDecision } from "./portal-policy";
import type { Portal } from "./server-config";

const SHOP = "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69";
const PRODUCT = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const ORDER = "CK-20260101-0001";

const portals = ["customer", "seller", "admin"] as const;
type Served = Partial<Record<Portal, boolean>>;

/** Which of the three portals serve a request. */
function served(method: string, path: string): Record<Portal, boolean> {
  const answer = (portal: Portal) => decideRoute(portal, method, path).kind === "allow";
  return {
    customer: answer("customer"),
    seller: answer("seller"),
    admin: answer("admin"),
  };
}

function expectServedBy(method: string, path: string, who: readonly ("customer" | "seller" | "admin")[]) {
  const expected: Served = {
    customer: who.includes("customer"),
    seller: who.includes("seller"),
    admin: who.includes("admin"),
  };
  expect(served(method, path), `${method} ${path}`).toEqual(expected);
}

describe("page isolation", () => {
  const pages: [string, ("customer" | "seller" | "admin")[]][] = [
    ["/login", ["customer", "seller", "admin"]],
    ["/register", ["customer", "seller"]],
    ["/products", ["customer"]],
    [`/products/${PRODUCT}`, ["customer"]],
    ["/shops", ["customer"]],
    ["/shops/rose-garden", ["customer"]],
    ["/cart", ["customer"]],
    ["/checkout", ["customer"]],
    ["/account", ["customer"]],
    ["/account/orders", ["customer"]],
    [`/account/orders/${ORDER}`, ["customer"]],
    ["/seller", ["seller"]],
    [`/seller/shops/${SHOP}`, ["seller"]],
    [`/seller/shops/${SHOP}/orders`, ["seller"]],
    [`/seller/shops/${SHOP}/orders/${ORDER}`, ["seller"]],
    [`/seller/shops/${SHOP}/products`, ["seller"]],
    [`/seller/shops/${SHOP}/products/new`, ["seller"]],
    [`/seller/shops/${SHOP}/products/${PRODUCT}`, ["seller"]],
    ["/admin", ["admin"]],
    ["/admin/categories", ["admin"]],
    ["/admin/orders", ["admin"]],
    [`/admin/orders/${ORDER}`, ["admin"]],
    ["/admin/shops", ["admin"]],
    [`/admin/shops/${SHOP}`, ["admin"]],
    ["/admin/users", ["admin"]],
  ];

  it.each(pages)("%s is served by exactly %j", (path, who) => {
    expectServedBy("GET", path, who);
    expectServedBy("HEAD", path, who);
  });

  it("serves the customer home only to the customer portal and redirects the others to their own home", () => {
    expectServedBy("GET", "/", ["customer"]);
    expect(decideRoute("seller", "GET", "/")).toEqual({ kind: "redirect", location: "/seller" });
    expect(decideRoute("admin", "GET", "/")).toEqual({ kind: "redirect", location: "/admin" });
  });

  it("flags exactly the private pages as needing a session", () => {
    const needsSession = (portal: Portal, path: string) => {
      const decision = decideRoute(portal, "GET", path);
      return decision.kind === "allow" && decision.sessionRequired;
    };
    for (const path of ["/cart", "/checkout", "/account", "/account/orders", `/account/orders/${ORDER}`]) {
      expect(needsSession("customer", path), path).toBe(true);
    }
    expect(needsSession("seller", "/seller")).toBe(true);
    expect(needsSession("seller", `/seller/shops/${SHOP}/products/new`)).toBe(true);
    expect(needsSession("admin", "/admin")).toBe(true);
    expect(needsSession("admin", "/admin/users")).toBe(true);
    for (const path of ["/login", "/register", "/products", "/shops", `/products/${PRODUCT}`]) {
      expect(needsSession("customer", path), path).toBe(false);
    }
  });

  it("denies a foreign page whatever the session, so a 404 precedes any login redirect", () => {
    // The decision has no session input at all: a foreign page is `deny`, never `allow` (which is what leads to a redirect).
    for (const [portal, path] of [
      ["customer", "/admin"],
      ["customer", "/seller"],
      ["seller", "/admin/users"],
      ["seller", "/account"],
      ["admin", "/seller"],
      ["admin", "/account/orders"],
      ["admin", "/register"],
    ] as const) {
      expect(decideRoute(portal, "GET", path), `${portal} ${path}`).toEqual({ kind: "deny" });
    }
  });

  it.each([
    "/unknown",
    "/api",
    "/api/",
    "/api/other",
    "/api/auth",
    "/api/auth/login/extra",
    "/_next/data/x.json",
    "/favicon.ico",
    "/robots.txt",
    "/media",
    "/admin/system",
    "/seller/shops",
    "/seller/shops/not-a-guid",
    `/seller/shops/${SHOP}/settings`,
    `/seller/shops/${SHOP}/products/new/extra`,
    "/admin/shops/not-a-guid",
    "/account/orders/",
    "/admin/",
    "/products/",
    "//admin",
    "/admin//users",
    "",
    "admin",
  ])("denies the unclassified or ambiguous path %j in every portal", (path) => {
    for (const portal of portals) {
      expect(decideRoute(portal, "GET", path), `${portal} ${path}`).toEqual({ kind: "deny" });
    }
  });

  it.each([
    "/ADMIN",
    "/Admin/users",
    "/SELLER",
    "/Products",
    "/%61dmin",
    "/admin%2fusers",
    "/admin%2Fusers",
    "/admin/%2e%2e/seller",
    "/seller/shops/%33f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69",
    "/admin/./users",
    "/admin/../seller",
    "/admin;x=1",
    "/admin\\users",
    "/admin\tusers",
    "/admin\nusers",
    "/admin users",
    "/admin/users?x=1",
    "/admin#frag",
    "/admin.rsc",
    "/admin/users.json",
  ])("never normalises the look-alike path %j into a served route", (path) => {
    for (const portal of portals) {
      expect(decideRoute(portal, "GET", path).kind, `${portal} ${path}`).toBe("deny");
    }
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT", "PROPFIND", "X"])(
    "serves no page for the method %s (a POST to a page would be a Server Action)",
    (method) => {
      for (const portal of portals) {
        for (const path of ["/", "/login", "/products", "/account", "/seller", "/admin"]) {
          expect(decideRoute(portal, method, path).kind, `${method} ${portal} ${path}`).not.toBe("allow");
        }
      }
    },
  );

  it("treats method names case-insensitively", () => {
    expect(decideRoute("customer", "get", "/products").kind).toBe("allow");
  });
});

describe("session endpoints and media", () => {
  it.each([
    ["POST", "/api/auth/login", ["customer", "seller", "admin"]],
    ["POST", "/api/auth/register", ["customer", "seller"]],
    ["POST", "/api/auth/refresh", ["customer", "seller", "admin"]],
    ["POST", "/api/auth/logout", ["customer", "seller", "admin"]],
    ["GET", `/media/${PRODUCT}`, ["customer", "seller", "admin"]],
  ] as const)("%s %s is served by %j", (method, path, who) => {
    expectServedBy(method, path, who);
  });

  it("offers administrators no registration", () => {
    expect(decideRoute("admin", "POST", "/api/auth/register")).toEqual({ kind: "deny" });
    expect(decideRoute("admin", "GET", "/register")).toEqual({ kind: "deny" });
  });

  it.each([
    ["GET", "/api/auth/login"],
    ["PUT", "/api/auth/login"],
    ["DELETE", "/api/auth/logout"],
    ["HEAD", `/media/${PRODUCT}`],
    ["POST", `/media/${PRODUCT}`],
    ["GET", "/media/not-a-guid"],
    ["GET", `/media/${PRODUCT}/extra`],
    ["GET", "/api/auth/Login"],
  ])("denies %s %s", (method, path) => {
    for (const portal of portals) expect(decideRoute(portal, method, path).kind).toBe("deny");
  });
});

describe("BFF allow-list (method and path)", () => {
  type Who = ("customer" | "seller" | "admin")[];
  const operations: [string, string, Who][] = [
    // shared
    ["GET", "/v1/me", ["customer", "seller", "admin"]],
    ["GET", "/v1/categories", ["customer", "seller"]],
    // customer
    ["GET", "/v1/shops", ["customer"]],
    ["GET", "/v1/shops/rose-garden", ["customer"]],
    ["GET", "/v1/products", ["customer"]],
    ["GET", `/v1/products/${PRODUCT}`, ["customer"]],
    ["GET", "/v1/cart", ["customer"]],
    ["DELETE", "/v1/cart", ["customer"]],
    ["PUT", `/v1/cart/items/${PRODUCT}`, ["customer"]],
    ["DELETE", `/v1/cart/items/${PRODUCT}`, ["customer"]],
    ["POST", "/v1/checkout", ["customer"]],
    ["GET", "/v1/me/orders", ["customer"]],
    ["GET", `/v1/me/orders/${ORDER}`, ["customer"]],
    ["POST", `/v1/me/orders/${ORDER}/cancel`, ["customer"]],
    // seller
    ["POST", "/v1/shops", ["seller"]],
    ["GET", "/v1/my/shops", ["seller"]],
    ["GET", `/v1/my/shops/${SHOP}`, ["seller"]],
    ["PUT", `/v1/my/shops/${SHOP}`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/resubmit`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/open`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/close`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/images`, ["seller"]],
    ["GET", `/v1/my/shops/${SHOP}/products`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/products`, ["seller"]],
    ["GET", `/v1/my/shops/${SHOP}/products/${PRODUCT}`, ["seller"]],
    ["PUT", `/v1/my/shops/${SHOP}/products/${PRODUCT}`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/products/${PRODUCT}/activate`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/products/${PRODUCT}/deactivate`, ["seller"]],
    ["GET", `/v1/my/shops/${SHOP}/orders`, ["seller"]],
    ["GET", `/v1/my/shops/${SHOP}/orders/${ORDER}`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/orders/${ORDER}/accept`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/orders/${ORDER}/start-preparation`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/orders/${ORDER}/mark-ready`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/orders/${ORDER}/mark-delivered`, ["seller"]],
    ["POST", `/v1/my/shops/${SHOP}/orders/${ORDER}/reject`, ["seller"]],
    // administrator
    ["GET", "/v1/admin/overview", ["admin"]],
    ["GET", "/v1/admin/users", ["admin"]],
    ["GET", "/v1/admin/categories", ["admin"]],
    ["POST", "/v1/admin/categories", ["admin"]],
    ["PUT", `/v1/admin/categories/${PRODUCT}`, ["admin"]],
    ["GET", "/v1/admin/shops", ["admin"]],
    ["GET", `/v1/admin/shops/${SHOP}`, ["admin"]],
    ["POST", `/v1/admin/shops/${SHOP}/approve`, ["admin"]],
    ["POST", `/v1/admin/shops/${SHOP}/reject`, ["admin"]],
    ["POST", `/v1/admin/shops/${SHOP}/suspend`, ["admin"]],
    ["POST", `/v1/admin/shops/${SHOP}/reinstate`, ["admin"]],
    ["PUT", `/v1/admin/shops/${SHOP}/commission`, ["admin"]],
    ["GET", "/v1/admin/orders", ["admin"]],
    ["GET", `/v1/admin/orders/${ORDER}`, ["admin"]],
    ["POST", `/v1/admin/orders/${ORDER}/record-payment`, ["admin"]],
    ["POST", `/v1/admin/orders/${ORDER}/cancel`, ["admin"]],
  ];

  const segmentsOf = (path: string) => path.slice(1).split("/");

  it.each(operations)("%s %s is allowed for exactly %j", (method, path, who) => {
    for (const portal of portals) {
      const expected = (who as readonly string[]).includes(portal);
      expect(isBffOperationAllowed(portal, method, segmentsOf(path)), `${portal} ${method} ${path}`).toBe(
        expected,
      );
      // The route decision (proxy level) agrees with the handler-level check on the same operation.
      expect(
        decideRoute(portal, method, `/api/bff${path}`).kind === "allow",
        `route ${portal} ${method} ${path}`,
      ).toBe(expected);
    }
  });

  it("grants each path exactly the methods listed for it, to the portals listed for it, and nothing else", () => {
    const everyMethod = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "TRACE"];
    const listed = new Map<string, Set<string>>();
    for (const [method, path] of operations) listed.set(path, (listed.get(path) ?? new Set()).add(method));
    for (const [path, methods] of listed) {
      const granted = everyMethod.filter((method) =>
        portals.some((portal) => isBffOperationAllowed(portal, method, segmentsOf(path))),
      );
      expect(new Set(granted), path).toEqual(methods);
    }
  });

  it("is exact about methods: a path allowed for GET is not allowed for POST, PUT or DELETE", () => {
    expect(isBffOperationAllowed("customer", "POST", segmentsOf("/v1/me"))).toBe(false);
    expect(isBffOperationAllowed("customer", "DELETE", segmentsOf("/v1/me"))).toBe(false);
    expect(isBffOperationAllowed("customer", "GET", segmentsOf("/v1/checkout"))).toBe(false);
    expect(isBffOperationAllowed("admin", "GET", segmentsOf(`/v1/admin/orders/${ORDER}/cancel`))).toBe(false);
    expect(isBffOperationAllowed("customer", "PUT", segmentsOf("/v1/cart"))).toBe(false);
    expect(isBffOperationAllowed("customer", "POST", segmentsOf("/v1/categories"))).toBe(false);
  });

  it("serves nothing to the removed combined mode or to any other unknown portal value", () => {
    for (const unknown of ["all", "ALL", "customer ", "", "root"] as unknown as Portal[]) {
      expect(isBffOperationAllowed(unknown, "GET", segmentsOf("/v1/me")), unknown).toBe(false);
      expect(decideRoute(unknown, "GET", "/login").kind, unknown).toBe("deny");
      expect(decideRoute(unknown, "GET", "/").kind, unknown).toBe("deny");
      expect(decideRoute(unknown, "POST", "/api/auth/login").kind, unknown).toBe("deny");
    }
  });

  it.each([
    ["GET", "/v1/admin/system/status"], // diagnostic; no screen uses it, so no portal forwards it
    ["GET", `/v1/media/${PRODUCT}`],
    ["POST", "/v1/auth/login"],
    ["POST", "/v1/auth/refresh"],
    ["POST", "/v1/auth/logout"],
    ["POST", "/v1/auth/register"],
    ["GET", "/v1/auth/me"],
    ["GET", "/v1"],
    ["GET", "/v2/me"],
    ["GET", "/me"],
    ["GET", "/v1/unknown"],
    ["GET", "/v1/admin"],
    ["GET", "/v1/admin/shops/pending"], // not a GUID
    ["GET", `/v1/admin/shops/${SHOP}/extra`],
    ["GET", "/v1/my"],
    ["GET", "/v1/my/shops/not-a-guid"],
    ["POST", `/v1/my/shops/${SHOP}/orders/${ORDER}/refund`],
    ["POST", `/v1/my/shops/${SHOP}/products/not-a-guid/activate`],
  ])("never forwards %s %s", (method, path) => {
    for (const portal of portals) {
      expect(isBffOperationAllowed(portal, method, segmentsOf(path)), `${portal} ${method} ${path}`).toBe(
        false,
      );
    }
  });

  it.each([
    ["case", ["v1", "Admin", "overview"]],
    ["case of v1", ["V1", "me"]],
    ["upper-case literal", ["v1", "ME"]],
    ["dot segment", ["v1", "admin", ".", "overview"]],
    ["parent segment", ["v1", "my", "..", "admin", "overview"]],
    ["parent into admin", ["v1", "categories", "..", "admin", "overview"]],
    ["encoded slash (decoded)", ["v1", "admin/overview"]],
    ["encoded backslash (decoded)", ["v1", "admin\\overview"]],
    ["empty segment (repeated separator)", ["v1", "", "me"]],
    ["empty trailing segment", ["v1", "me", ""]],
    ["leading empty segment", ["", "v1", "me"]],
    ["percent sign", ["v1", "%61dmin", "overview"]],
    ["double encoding", ["v1", "%252e%252e", "me"]],
    ["semicolon", ["v1", "me;x"]],
    ["control character", ["v1", "me\n"]],
    ["null byte", ["v1", "me\u0000"]],
    ["space", ["v1", "me "]],
    ["query in a segment", ["v1", "me?x=1"]],
    ["fragment in a segment", ["v1", "me#x"]],
    ["unicode look-alike", ["v1", "m\u0435"]],
    ["fullwidth", ["v1", "ａdmin", "overview"]],
    ["no segments", []],
    ["only the version", ["v1"]],
  ])("rejects an ambiguous path: %s", (_name, segments) => {
    for (const portal of portals) {
      for (const method of ["GET", "POST", "PUT", "DELETE"]) {
        expect(isBffOperationAllowed(portal, method, segments), `${portal} ${method}`).toBe(false);
      }
    }
  });

  it("ignores everything but the request method (an override header is not an input)", () => {
    // The function takes the portal, the method and the segments only; there is no other channel to influence the decision.
    expect(isBffOperationAllowed("customer", "GET", ["v1", "me"])).toBe(true);
    expect(isBffOperationAllowed("customer", "POST", ["v1", "me"])).toBe(false);
  });

  it("matches a GUID segment canonically, in either letter case", () => {
    expect(isBffOperationAllowed("seller", "GET", ["v1", "my", "shops", SHOP.toUpperCase()])).toBe(true);
    expect(isBffOperationAllowed("seller", "GET", ["v1", "my", "shops", `${SHOP}0`])).toBe(false);
    expect(isBffOperationAllowed("seller", "GET", ["v1", "my", "shops", `{${SHOP}}`])).toBe(false);
    expect(isBffOperationAllowed("seller", "GET", ["v1", "my", "shops", SHOP.replaceAll("-", "")])).toBe(
      false,
    );
  });

  it("applies the route decision to the raw (still encoded) path, which is stricter than the decoded check", () => {
    expect(decideRoute("customer", "GET", "/api/bff/v1/%6de").kind).toBe("deny");
    expect(decideRoute("customer", "GET", "/api/bff/v1/me/").kind).toBe("deny");
    expect(decideRoute("customer", "GET", "/api/bff").kind).toBe("deny");
    expect(decideRoute("customer", "GET", "/api/bff/").kind).toBe("deny");
    expect(decideRoute("customer", "GET", "/api/bff/v1/me").kind).toBe("allow");
  });
});

describe("portal home", () => {
  it.each([
    ["customer", "/account"],
    ["seller", "/seller"],
    ["admin", "/admin"],
  ] as const)("%s lands on %s", (portal, home) => {
    expect(portalHome(portal)).toBe(home);
    // Every landing page is itself served by its portal.
    const decision: RouteDecision = decideRoute(portal, "GET", home);
    expect(decision.kind).toBe("allow");
  });
});
