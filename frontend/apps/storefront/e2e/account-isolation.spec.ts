import { expect, test, type Page, type Route } from "@playwright/test";
import { newPortalContext, sessionCookieNames } from "./portals";

// Full stack: browser -> BFF -> ASP.NET Core API -> PostgreSQL, synthetic accounts only.
// Customer A's session ends while A's data is cached in the tab, and customer B signs in in the same tab. B must never see
// anything of A, not even for a moment, and a response that was still on its way for A must not reach B.
test.skip(!process.env.E2E_FULL_STACK, "Requires the API and PostgreSQL (set E2E_FULL_STACK=1).");

const PASSWORD = "correct-horse-battery";
const marker = Date.now().toString(36);
const emailA = `isolation.a.${marker}@example.com`;
const emailB = `isolation.b.${marker}@example.com`;

async function register(page: Page, email: string) {
  await page.goto("/register");
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByText(email)).toBeVisible();
}

test("a session that ends in a tab never shows its data to the next customer who signs in there", async ({
  browser,
}) => {
  // Customer B exists beforehand (own browser context, own cookie jar).
  const contextB = await newPortalContext(browser, "customer");
  await register(await contextB.newPage(), emailB);
  await contextB.close();

  const context = await newPortalContext(browser, "customer");
  const page = await context.newPage();

  // From the moment A's session is over, record whether A's address is ever present in any document of this tab (the
  // marker survives the full page loads in sessionStorage; it is test-only and holds no credentials).
  await page.addInitScript(() => {
    const check = () => {
      const watched = window.sessionStorage.getItem("watch");
      if (watched && document.body?.innerText.includes(watched)) window.sessionStorage.setItem("leak", "1");
    };
    new MutationObserver(check).observe(document, { childList: true, subtree: true, characterData: true });
    window.addEventListener("DOMContentLoaded", check);
  });

  await register(page, emailA);

  // A opens the order list (client-side navigation, so A's cache lives in this tab) ...
  await page.getByRole("link", { name: "My orders", exact: true }).first().click();
  await expect(page).toHaveURL(/\/account\/orders$/);
  await expect(page.getByText("No orders yet")).toBeVisible();

  // ... asks for another list, and that answer stays on its way.
  let held: Route | undefined;
  const requested = new Promise<void>((resolve) => {
    void page.route("**/api/bff/v1/me/orders?*", async (route) => {
      held = route;
      resolve();
    });
  });
  await page.getByLabel("Filter by status").selectOption({ label: "Paid" });
  await requested;

  // A's session ends (both cookies gone) and the tab moves to the sign-in page without a page load.
  for (const name of sessionCookieNames("customer")) await context.clearCookies({ name });
  await page.evaluate((watched) => window.sessionStorage.setItem("watch", watched), emailA);
  await page.getByRole("link", { name: "Sign in", exact: true }).first().click();
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByText(emailA)).toHaveCount(0);

  // B signs in in the same tab.
  await page.getByLabel(/^Email/).fill(emailB);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByText(emailB)).toBeVisible();

  // A's late answer arrives (or is dropped with the old document: either way it is not B's).
  await held
    ?.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [
          {
            orderNumber: "CS000000-LEAKED",
            shopName: "A private shop",
            status: "Paid",
            total: 1,
            currency: "AZN",
            createdAt: "2026-01-01T00:00:00Z",
            deliveryDate: "2026-01-02",
          },
        ],
        page: 1,
        pageSize: 10,
        totalCount: 1,
        totalPages: 1,
      }),
    })
    .catch(() => undefined);

  await page.getByRole("link", { name: "My orders", exact: true }).first().click();
  await expect(page.getByText("No orders yet")).toBeVisible();
  await expect(page.getByText("CS000000-LEAKED")).toHaveCount(0);
  await expect(page.getByText(emailA)).toHaveCount(0);
  expect(await page.evaluate(() => window.sessionStorage.getItem("leak"))).toBeNull();
  await context.close();
});

test("signing out and signing in as someone else in the same tab shows only the new account", async ({
  browser,
}) => {
  const context = await newPortalContext(browser, "customer");
  const page = await context.newPage();
  await register(page, `isolation.c.${marker}@example.com`);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText(`isolation.c.${marker}@example.com`)).toHaveCount(0);

  await page.getByRole("link", { name: "Sign in", exact: true }).first().click();
  await page.getByLabel(/^Email/).fill(emailB);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByText(emailB)).toBeVisible();
  await expect(page.getByText(`isolation.c.${marker}@example.com`)).toHaveCount(0);
  await context.close();
});
