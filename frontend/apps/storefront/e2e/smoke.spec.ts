import { spawn } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";

// Configuration validation in the real, built server (`next start`). Verified for Next 16.4.6: production does not run
// instrumentation.ts when the process starts but when it prepares to handle its FIRST REQUEST, and a failure is
// remembered, so every request fails (500) and nothing of the application is ever served: the process stays up but
// can never become ready (a readiness probe or health check fails). A process exit at boot needs a container
// entrypoint, which belongs to the container milestone (M5). A valid control run proves the harness can tell them apart.
// These tests need the local production build, so they are not registered when the suite targets an external stack.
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
const STARTUP_PORT = "3987"; // not 3000: the Playwright web server is running there
const STARTUP_URL = `http://127.0.0.1:${STARTUP_PORT}/login`;

async function withServer(
  configuration: Record<string, string>,
  check: (server: { status: () => Promise<number>; output: () => string }) => Promise<void>,
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    PORT: STARTUP_PORT,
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
  const child = spawn(process.execPath, [next, "start", "--port", STARTUP_PORT], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));

  const status = async () => (await fetch(STARTUP_URL, { redirect: "manual" })).status;
  try {
    // Wait (condition-based, no fixed sleep) until the server answers at all.
    await expect
      .poll(async () => status().catch(() => 0), { timeout: 60_000, intervals: [250] })
      .toBeGreaterThan(0);
    await check({ status, output: () => output });
  } finally {
    child.kill();
    await exited;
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
    name: "PORTAL=all runs in production",
    configuration: { PORTAL: "all", APP_ORIGIN: "https://cicek.example" },
    expected: "PORTAL=all is permitted only",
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

if (!process.env.E2E_BASE_URL) {
  for (const scenario of invalidConfigurations) {
    test(`the server never serves the application when ${scenario.name}`, async () => {
      test.setTimeout(120_000);
      await withServer(scenario.configuration, async (server) => {
        expect(await server.status()).toBeGreaterThanOrEqual(500);
        expect(await server.status()).toBeGreaterThanOrEqual(500); // the failure is remembered, not retried into success
        await expect.poll(() => server.output(), { timeout: 10_000 }).toContain(scenario.expected);
        expect(server.output()).not.toContain("topsecret");
      });
    });
  }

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
}

// Runs against the storefront alone (no API needed for navigation, validation and guards).
test("home page renders the shell and navigates to sign in", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.getByRole("navigation", { name: "Main menu" }).getByRole("link", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/login$/);
});

test("private pages redirect anonymous visitors to sign in", async ({ page }) => {
  for (const path of ["/account", "/cart", "/seller", "/admin"]) {
    await page.goto(path);
    await expect(page).toHaveURL(new RegExp(`/login\\?next=${encodeURIComponent(path)}$`));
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
