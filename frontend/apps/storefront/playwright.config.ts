import { defineConfig, devices } from "@playwright/test";
import { EXTERNAL_STACK, PORTAL_URLS, localeCookies } from "./e2e/portals";

// The customer portal is the default origin of a test; seller and admin tests open their own contexts (e2e/portals.ts).
const baseURL = PORTAL_URLS.customer;

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.ts",
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  // A retry keeps the diagnostics (trace of the failed attempt) but a test that needed one must still fail the CI gate.
  failOnFlakyTests: !!process.env.CI,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    // Tests run in English so selectors do not depend on the market default (Azerbaijani). Locale behaviour has its own test.
    storageState: { cookies: localeCookies(), origins: [] },
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] }, grepInvert: /@real-browser/ },
    // Playwright's bundled Chromium ships without Azerbaijani ICU data. Formatting for the market locale is therefore
    // verified in the installed Google Chrome (npx playwright test --project=chrome).
    { name: "chrome", use: { ...devices["Desktop Chrome"], channel: "chrome" }, grep: /@real-browser/ },
    // Targeted cross-browser coverage (specs tagged @cross-browser). Playwright's Firefox and WebKit builds, not real devices.
    { name: "firefox", use: { ...devices["Desktop Firefox"] }, grep: /@cross-browser/ },
    { name: "webkit", use: { ...devices["Desktop Safari"] }, grep: /@cross-browser/ },
  ],
  // Without an external stack the storefront-only smoke run starts ONE customer process from the production build. Its
  // configuration is explicit: no portal or origin is inherited from the surrounding shell.
  webServer: EXTERNAL_STACK
    ? undefined
    : {
        command: "npm run start",
        url: baseURL,
        reuseExistingServer: true,
        timeout: 120_000,
        env: {
          PORTAL: "customer",
          CICEK_ENVIRONMENT: "development",
          COOKIE_SECURE: "false",
          API_BASE_URL: process.env.API_BASE_URL ?? "http://localhost:5080",
          APP_ORIGIN: PORTAL_URLS.customer,
          CUSTOMER_PORTAL_ORIGIN: PORTAL_URLS.customer,
          SELLER_PORTAL_ORIGIN: PORTAL_URLS.seller,
          ADMIN_PORTAL_ORIGIN: PORTAL_URLS.admin,
        },
      },
});
