// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { NOINDEX, PRIVATE_PAGE_ROBOTS, portalRobots, robotsHeader } from "./robots";
import type { Portal } from "./server-config";

describe("portalRobots / robotsHeader", () => {
  it("never indexes the seller and administrator portals", () => {
    for (const portal of ["seller", "admin"] as const) {
      expect(portalRobots(portal)).toEqual({ index: false, follow: false });
      expect(robotsHeader(portal)).toBe("noindex, nofollow");
    }
  });

  it("leaves the storefront's public pages indexable (no default, no header)", () => {
    expect(portalRobots("customer")).toBeUndefined();
    expect(robotsHeader("customer")).toBeNull();
  });

  it("answers restrictively for a value outside the known portals", () => {
    expect(portalRobots("unknown" as Portal)).toEqual(NOINDEX);
    expect(robotsHeader("unknown" as Portal)).toBe("noindex, nofollow");
  });

  it("uses the same directive for private pages", () => {
    expect(PRIVATE_PAGE_ROBOTS).toEqual({ index: false, follow: false });
  });
});

function pageFiles(dir: string, name = "page.tsx"): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return pageFiles(path, name);
    return entry === name ? [path] : [];
  });
}

const appDir = resolve(__dirname, "..", "app");
const pages = pageFiles(appDir).map((file) => ({
  route: "/" + relative(appDir, file).split(sep).slice(0, -1).join("/"),
  source: readFileSync(file, "utf8"),
}));

describe("page metadata", () => {
  const privateRoutes = /^\/(seller|admin|account|cart|checkout|login|register)(\/|$)/;

  it("finds the application's pages", () => {
    expect(pages.length).toBeGreaterThan(20);
  });

  it.each(pages.filter((p) => privateRoutes.test(p.route)))(
    "declares the private-page directive on $route",
    ({ source }) => {
      expect(source).toContain("robots: PRIVATE_PAGE_ROBOTS");
    },
  );

  it("never declares robots with an inline value that could weaken a portal default", () => {
    for (const { route, source } of pages) {
      const inline = /robots:\s*\{/.test(source);
      expect(inline, `${route} sets an inline robots object`).toBe(false);
    }
  });

  it("never lets a nested layout override the portal-wide robots default", () => {
    const layouts = pageFiles(appDir, "layout.tsx").filter((file) => file !== join(appDir, "layout.tsx"));
    expect(layouts.length).toBeGreaterThan(0);
    for (const file of layouts) expect(readFileSync(file, "utf8"), file).not.toMatch(/robots/);
  });

  it("keeps the public storefront pages free of any robots override", () => {
    const publicRoutes = ["/", "/products", "/products/[productId]", "/shops", "/shops/[slug]"];
    for (const route of publicRoutes) {
      const page = pages.find((p) => p.route === (route === "/" ? "/" : route));
      expect(page, route).toBeDefined();
      expect(page!.source).not.toMatch(/robots/);
    }
  });
});
