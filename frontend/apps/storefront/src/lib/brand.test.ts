// @vitest-environment node
import { describe, expect, it } from "vitest";
import { BRAND_LOGO, brandName, portalLabel, rootMetadata } from "./brand";
import { getMessages, locales } from "./i18n/messages";

describe("display brand", () => {
  it("resolves the localized display name from the catalogs only (the temporary names are kept)", () => {
    expect(brandName(getMessages("az"))).toBe("Çiçək");
    expect(brandName(getMessages("tr"))).toBe("Çiçek");
    expect(brandName(getMessages("en"))).toBe("Çiçek");
  });

  it("has no approved logo yet, so the name is shown as text", () => {
    expect(BRAND_LOGO).toBeNull();
  });

  it.each(locales)("labels only the portals that are not the storefront (%s)", (locale) => {
    const messages = getMessages(locale);
    expect(portalLabel(messages, "customer")).toBeNull();
    expect(portalLabel(messages, "seller")).toBe(messages.nav.portalSeller);
    expect(portalLabel(messages, "admin")).toBe(messages.nav.portalAdmin);
    expect(messages.nav.portalSeller).not.toBe(messages.nav.portalAdmin);
  });
});

describe("rootMetadata", () => {
  const messages = getMessages("az");

  it("composes 'Page · Name' on the storefront and leaves indexing to each page", () => {
    const metadata = rootMetadata(messages, "customer");
    expect(metadata.title).toEqual({ default: "Çiçək", template: "%s · Çiçək" });
    expect(metadata.robots).toBeUndefined();
    expect(metadata.applicationName).toBe("Çiçək");
    expect(metadata.description).toBe(messages.home.subtitle);
  });

  it.each(["seller", "admin"] as const)("names the %s portal in the title and forbids indexing", (portal) => {
    const metadata = rootMetadata(messages, portal);
    const label = portalLabel(messages, portal)!;
    expect(metadata.title).toEqual({ default: `Çiçək · ${label}`, template: `%s · Çiçək · ${label}` });
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });

  it("carries no technical identifier, URL or secret", () => {
    for (const portal of ["customer", "seller", "admin"] as const) {
      expect(JSON.stringify(rootMetadata(messages, portal))).not.toMatch(
        /cicek_|cookie|audience|http|token/i,
      );
    }
  });
});
