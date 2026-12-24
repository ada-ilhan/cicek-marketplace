import type { Browser, BrowserContext, Page } from "@playwright/test";

// The three portals are three origins, each served by its own process (one image, PORTAL selects the portal). A browser keeps
// cookies per HOST, so the seller and admin hosts (seller.localhost / admin.localhost) never receive the customer cookies;
// different ports on one host would not isolate them. The Compose end-to-end stack publishes them at the URLs below.
export type PortalName = "customer" | "seller" | "admin";

/** True when Playwright runs against a stack that is already up (the Compose job); false when it starts its own server. */
export const EXTERNAL_STACK = Boolean(process.env.E2E_EXTERNAL_STACK);

export const PORTAL_URLS: Record<PortalName, string> = {
  customer: process.env.E2E_CUSTOMER_URL ?? "http://localhost:3000",
  seller: process.env.E2E_SELLER_URL ?? "http://seller.localhost:3001",
  admin: process.env.E2E_ADMIN_URL ?? "http://admin.localhost:3002",
};

/** A second customer process behind the SAME customer origin (published on another port); null when not provided. */
export const CUSTOMER_B_URL = process.env.E2E_CUSTOMER_B_URL ?? null;

/** The portal's cookie names. Only these exist; the pre-portal and the removed combined names are never issued. */
export const sessionCookieNames = (portal: PortalName) =>
  [`cicek_${portal}_at`, `cicek_${portal}_rt`] as const;

/** Locale cookie for each portal host, so tests run in English whichever portal they visit (cookies ignore the port). */
export function localeCookies(locale = "en") {
  return [...new Set(Object.values(PORTAL_URLS).map((url) => new URL(url).hostname))].map((domain) => ({
    name: "cicek_locale",
    value: locale,
    domain,
    path: "/",
    expires: -1,
    httpOnly: false,
    secure: false,
    sameSite: "Lax" as const,
  }));
}

/** A fresh browser context (own cookie jar) whose relative URLs resolve against the given portal's origin. */
export function newPortalContext(
  browser: Browser,
  portal: PortalName,
  locale = "en",
): Promise<BrowserContext> {
  return browser.newContext({
    baseURL: PORTAL_URLS[portal],
    storageState: { cookies: localeCookies(locale), origins: [] },
  });
}

export async function newPortalPage(browser: Browser, portal: PortalName, locale = "en"): Promise<Page> {
  return (await newPortalContext(browser, portal, locale)).newPage();
}
