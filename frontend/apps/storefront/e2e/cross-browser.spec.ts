import { expect, test, type Browser, type Page } from "@playwright/test";
import { PORTAL_URLS, newPortalContext, newPortalPage } from "./portals";

// Targeted cross-browser coverage (Chromium, Firefox and Playwright's WebKit build; tagged @cross-browser): authentication,
// portal navigation, a confirmation dialog, session coordination between tabs and the three languages. Not a complete
// matrix and not a real-device Safari certification. Full stack, synthetic accounts only.
test.skip(
  !process.env.E2E_FULL_STACK || !process.env.E2E_ADMIN_EMAIL || !process.env.E2E_ADMIN_PASSWORD,
  "Requires the API, PostgreSQL and an administrator account.",
);

const PASSWORD = "correct-horse-battery";
const marker = Date.now().toString(36);
let counter = 0;
const email = (who: string) => `xb.${who}.${marker}.${counter++}@example.com`;

/** Language independent: the sign-in form is addressed by field type, so the same steps run in every language. */
async function signInByType(page: Page, user: string, password: string, home: RegExp) {
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user);
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(home);
}

/** A florist applies through the seller portal's own BFF, as a real applicant would; returns the application's id. */
async function createPendingApplication(browser: Browser): Promise<string> {
  const seller = await newPortalPage(browser, "seller");
  await seller.goto("/register");
  await seller.getByLabel(/^Email/).fill(email("applicant"));
  await seller.getByLabel(/^Password/).fill(PASSWORD);
  await seller.getByRole("button", { name: "Create account" }).click();
  await expect(seller).toHaveURL(/\/seller$/);
  const created = await seller.request.fetch("/api/bff/v1/shops", {
    method: "POST",
    headers: { origin: PORTAL_URLS.seller },
    data: {
      name: `XB Applicant ${marker}`,
      description: "Waiting for review",
      contactEmail: email("shop"),
      contactPhone: "+994 12 000 00 02",
      addressLine: "Nizami 3",
      district: "Nasimi",
      city: "Baku",
      postalCode: "AZ1000",
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const id = ((await created.json()) as { id: string }).id;
  await seller.context().close();
  return id;
}
test("@cross-browser reports the session-coordination features this browser offers and signs the administrator in", async ({
  browser,
  browserName,
}) => {
  const page = await newPortalPage(browser, "admin");
  await page.goto("/login");
  const features = await page.evaluate(() => ({
    webLocks: typeof navigator.locks?.request === "function",
    broadcastChannel: typeof BroadcastChannel === "function",
  }));
  // Recorded as evidence of what was actually available in this engine; sign-in below must work where they exist.
  test.info().annotations.push({ type: `features-${browserName}`, description: JSON.stringify(features) });
  expect(features).toEqual({ webLocks: true, broadcastChannel: true });

  await signInByType(page, process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!, /\/admin$/);
  await page.getByRole("link", { name: "System status" }).first().click();
  await expect(page).toHaveURL(/\/admin\/system$/);
  await expect(page.getByRole("heading", { level: 1, name: "System status" })).toBeVisible();
  await expect(page.getByText("Database and migrations ready")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.context().close();
});

test("@cross-browser the reject dialog holds focus, requires a reason, closes with Escape and returns focus", async ({
  browser,
}) => {
  const admin = await newPortalPage(browser, "admin");
  await signInByType(admin, process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!, /\/admin$/);
  // The dialog is only opened and dismissed, so the application stays pending and every later browser project reuses it:
  // one application for the whole run (applications are rate limited per client, and a run must not exhaust that budget).
  const listed = await admin.request.get(
    `/api/bff/v1/admin/shops?status=PendingApproval&q=${encodeURIComponent("XB Applicant")}`,
  );
  expect(listed.ok(), `listing pending applications answered ${listed.status()}`).toBe(true);
  const found = ((await listed.json()) as { items: { shop: { id: string } }[] }).items[0];
  const shopId = found ? found.shop.id : await createPendingApplication(browser);
  await admin.setViewportSize({ width: 390, height: 844 });
  await admin.goto(`/admin/shops/${shopId}`);
  const trigger = admin.getByRole("button", { name: "Reject" });
  await trigger.click();
  const dialog = admin.getByRole("dialog", { name: "Reject this application?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox")).toBeFocused();

  // Focus stays inside: Tab through every control and it wraps; the page behind is inert.
  for (let i = 0; i < 5; i++) {
    await admin.keyboard.press("Tab");
    expect(await admin.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')))).toBe(
      true,
    );
  }
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect(dialog.getByText("A reason is required.")).toBeVisible();

  await admin.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(admin.locator("[inert]")).toHaveCount(0);
  await admin.context().close();
});

test("@cross-browser signing out in one tab leads the other tab of the same browser away (tab coordination)", async ({
  browser,
}) => {
  const context = await newPortalContext(browser, "customer");
  const first = await context.newPage();
  await first.goto("/register");
  await first.getByLabel(/^Email/).fill(email("tabs"));
  await first.getByLabel(/^Password/).fill(PASSWORD);
  await first.getByRole("button", { name: "Create account" }).click();
  await expect(first).toHaveURL(/\/account$/);
  const second = await context.newPage();
  await second.goto("/account");
  await expect(second.getByRole("button", { name: "Sign out" })).toBeVisible();

  await first.getByRole("button", { name: "Sign out" }).click();

  await expect(second).toHaveURL(/\/login/, { timeout: 15_000 });
  await context.close();
});

const languages = [
  { locale: "az", lang: "az", products: "Məhsullar", shops: "Çiçəkçilər" },
  { locale: "tr", lang: "tr", products: "Ürünler", shops: "Çiçekçiler" },
  { locale: "en", lang: "en", products: "Products", shops: "Florists" },
] as const;

for (const language of languages) {
  test(`@cross-browser the storefront renders in ${language.locale}: document language and navigation text`, async ({
    browser,
  }) => {
    const page = await newPortalPage(browser, "customer", language.locale);
    await page.goto("/products");
    await expect(page.locator("html")).toHaveAttribute("lang", language.lang);
    await expect(page.getByRole("heading", { level: 1, name: language.products })).toBeVisible();
    await page.goto("/shops");
    await expect(page.getByRole("heading", { level: 1, name: language.shops })).toBeVisible();
    await page.context().close();
  });
}
