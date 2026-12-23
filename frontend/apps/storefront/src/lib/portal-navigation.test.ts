// @vitest-environment node
import { describe, expect, it } from "vitest";
import { crossPortalHref, portalNavigation } from "./portal-navigation";

const origins = {
  customer: "https://cicek.example",
  seller: "https://seller.cicek.example",
  admin: "https://admin.cicek.example",
} as const;

describe("crossPortalHref", () => {
  it("builds a link from the configured origin and a safe path only", () => {
    expect(crossPortalHref(origins, "seller", "/seller")).toBe("https://seller.cicek.example/seller");
    expect(crossPortalHref(origins, "admin", "/admin")).toBe("https://admin.cicek.example/admin");
  });

  it("is null for a portal whose origin is not configured", () => {
    expect(crossPortalHref({}, "seller", "/seller")).toBeNull();
    expect(crossPortalHref({ customer: origins.customer }, "admin", "/admin")).toBeNull();
  });

  it.each([
    "//evil.example",
    "//evil.example/seller",
    "/\\evil.example",
    "https://evil.example/seller",
    "javascript:alert(1)",
    "seller",
    "",
    "/seller?token=abc",
    "/seller#frag",
    "/seller/../admin",
    "/%2fevil.example",
    "/seller\nx",
  ])("never builds a link from the unsafe path %j", (path) => {
    const href = crossPortalHref(origins, "seller", path);
    if (href !== null) {
      // Whatever is accepted stays on the configured origin and carries no credentials, query or fragment.
      const url = new URL(href);
      expect(url.origin).toBe(origins.seller);
      expect(url.username + url.password + url.search + url.hash).toBe("");
    }
    expect(href).toBeNull();
  });
});

describe("portalNavigation", () => {
  it("offers everything, relative, in development all mode", () => {
    expect(portalNavigation({ portal: "all", portalOrigins: {} })).toEqual({
      home: "/account",
      customerPages: true,
      registration: true,
      sellerHref: "/seller",
      adminHref: "/admin",
    });
  });

  it("links the customer site outward only to configured origins", () => {
    expect(portalNavigation({ portal: "customer", portalOrigins: origins })).toEqual({
      home: "/account",
      customerPages: true,
      registration: true,
      sellerHref: "https://seller.cicek.example/seller",
      adminHref: "https://admin.cicek.example/admin",
    });
    expect(portalNavigation({ portal: "customer", portalOrigins: {} })).toMatchObject({
      sellerHref: null,
      adminHref: null,
    });
  });

  it("shows the seller portal only seller pages and no link to the administrator portal", () => {
    expect(portalNavigation({ portal: "seller", portalOrigins: origins })).toEqual({
      home: "/seller",
      customerPages: false,
      registration: true,
      sellerHref: "/seller",
      adminHref: null,
    });
  });

  it("shows the administrator portal only administrator pages, no registration and no link to the seller portal", () => {
    expect(portalNavigation({ portal: "admin", portalOrigins: origins })).toEqual({
      home: "/admin",
      customerPages: false,
      registration: false,
      sellerHref: null,
      adminHref: "/admin",
    });
  });

  it("never contains a credential, a token or a query", () => {
    for (const portal of ["customer", "seller", "admin", "all"] as const) {
      const text = JSON.stringify(
        portalNavigation({ portal, portalOrigins: portal === "all" ? {} : origins }),
      );
      expect(text).not.toMatch(/[?#@]|token|password/i);
    }
  });
});
