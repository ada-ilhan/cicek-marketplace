import { spawn } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";

// Startup validation of the real server: the built application must exit with code 1 at startup (instead of serving
// requests) when the portal configuration is invalid. Next binds the port first and holds every request until
// instrumentation succeeds, so the proof is the exit code and the message, not a closed port. Each child gets an
// explicit configuration, not the job's.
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

async function startServer(configuration: Record<string, string>) {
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
  Object.assign(env, { API_BASE_URL: "http://localhost:5080", ...configuration });

  const next = path.join(process.cwd(), "..", "..", "node_modules", "next", "dist", "bin", "next");
  const child = spawn(process.execPath, [next, "start", "--port", STARTUP_PORT], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));

  try {
    const exit = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 60_000); // still running: it did not refuse to start
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    return { exit, output };
  } finally {
    child.kill(); // no-op once exited; stops a server that wrongly started
  }
}

const invalidStartups: { name: string; configuration: Record<string, string>; expected: string }[] = [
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

for (const scenario of invalidStartups) {
  test(`the server refuses to start when ${scenario.name}`, async () => {
    test.setTimeout(90_000);
    const { exit, output } = await startServer(scenario.configuration);
    expect(exit).toBe(1);
    expect(output).toContain(scenario.expected);
    expect(output).not.toContain("topsecret");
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
