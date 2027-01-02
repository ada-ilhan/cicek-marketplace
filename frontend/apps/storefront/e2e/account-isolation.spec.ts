import { expect, test, type Browser, type Page, type Route } from "@playwright/test";
import { newPortalContext, sessionCookieNames } from "./portals";

// Full stack: browser -> BFF -> ASP.NET Core API -> PostgreSQL, synthetic accounts only.
// Customer A's session ends while A's data is cached in the tab, and customer B signs in in the same tab. B must never see
// anything of A, not even for a moment. (A request still on its way for A is answered "not signed in" here; a late answer that
// carries A's data is covered at component level in src/lib/query-client.test.tsx and session-customer-transition.test.tsx,
// because a sign-in in the browser ends in a full page load that aborts such a request.)
test.skip(!process.env.E2E_FULL_STACK, "Requires the API and PostgreSQL (set E2E_FULL_STACK=1).");

const PASSWORD = "correct-horse-battery";
let accounts = 0;
const newEmail = (who: string) =>
  `isolation.${who}.${Date.now().toString(36)}.${process.pid}.${accounts++}@example.com`;

async function register(page: Page, email: string) {
  await page.goto("/register");
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByText(email)).toBeVisible();
}

/** An account that exists before the scenario starts (own browser context, own cookie jar). */
async function existingAccount(browser: Browser, who: string): Promise<string> {
  const email = newEmail(who);
  const context = await newPortalContext(browser, "customer");
  await register(await context.newPage(), email);
  await context.close();
  return email;
}

async function signIn(page: Page, email: string) {
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByText(email)).toBeVisible();
}

const ordersList = "**/api/bff/v1/me/orders?*";
const refused = {
  status: 401,
  contentType: "application/json",
  body: JSON.stringify({ status: 401, title: "Unauthorized" }),
};

test("a session that ends in a tab never shows its data to the next customer who signs in there", async ({
  browser,
}) => {
  const emailB = await existingAccount(browser, "b");
  const emailA = newEmail("a");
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

  // A opens the order list (client-side navigation, so A's cache lives in this tab).
  await page.getByRole("link", { name: "My orders", exact: true }).first().click();
  await expect(page).toHaveURL(/\/account\/orders$/);
  await expect(page.getByText("No orders yet")).toBeVisible();

  // Every further list request of A stays on its way until the test decides.
  const held: Route[] = [];
  await page.route(ordersList, (route) => void held.push(route));
  await page.getByLabel("Filter by status").selectOption({ label: "Paid" });
  await expect.poll(() => held.length).toBe(1);

  // A's session ends (both cookies gone); the pending request is answered "not signed in".
  for (const name of sessionCookieNames("customer")) await context.clearCookies({ name });
  await page.evaluate((watched) => window.sessionStorage.setItem("watch", watched), emailA);
  await held[0]!.fulfill(refused);
  await page.unroute(ordersList); // later list requests (B's) go through

  // The tab drops A: opening the account page does not show A's cached account on a dead session, it leads to sign-in.
  await page
    .getByRole("link", { name: /^(my )?account$/i })
    .first()
    .click();
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByText(emailA)).toHaveCount(0);

  // B signs in in the same tab (the sign-in ends in a full page load).
  await signIn(page, emailB);

  await page.getByRole("link", { name: "My orders", exact: true }).first().click();
  await expect(page.getByText("No orders yet")).toBeVisible();
  await expect(page.getByText(emailA)).toHaveCount(0);
  expect(await page.evaluate(() => window.sessionStorage.getItem("leak"))).toBeNull();
  await context.close();
});

test("signing out and signing in as someone else in the same tab shows only the new account", async ({
  browser,
}) => {
  const other = await existingAccount(browser, "d");
  const first = newEmail("c");
  const context = await newPortalContext(browser, "customer");
  const page = await context.newPage();
  await register(page, first);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText(first)).toHaveCount(0);

  await page.getByRole("link", { name: "Sign in", exact: true }).first().click();
  await signIn(page, other);
  await expect(page.getByText(first)).toHaveCount(0);
  await context.close();
});

// Two tabs of one browser share the portal's cookies, so a tab that stays open must not go on presenting the account the
// browser no longer has. Real browser, same context (same cookie jar), nothing is done in the second tab.
test("a second tab drops the first account when another customer signs in elsewhere in the browser", async ({
  browser,
}) => {
  const emailB = await existingAccount(browser, "f");
  const emailA = newEmail("e");
  const context = await newPortalContext(browser, "customer");
  const first = await context.newPage();
  await register(first, emailA);
  const second = await context.newPage();
  await second.goto("/account");
  await expect(second.getByText(emailA)).toBeVisible();

  // A's session ends for the whole browser, and B signs in in the first tab.
  for (const name of sessionCookieNames("customer")) await context.clearCookies({ name });
  await first.goto("/login");
  await signIn(first, emailB);

  await expect(second.getByText(emailB)).toBeVisible({ timeout: 15_000 });
  await expect(second.getByText(emailA)).toHaveCount(0);
  await context.close();
});

test("signing out in one tab leads the other tabs away from the account", async ({ browser }) => {
  const emailA = newEmail("g");
  const context = await newPortalContext(browser, "customer");
  const first = await context.newPage();
  await register(first, emailA);
  const second = await context.newPage();
  await second.goto("/account");
  await expect(second.getByText(emailA)).toBeVisible();

  await first.getByRole("button", { name: "Sign out" }).click();

  await expect(second).toHaveURL(/\/login/, { timeout: 15_000 });
  await expect(second.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect(second.getByText(emailA)).toHaveCount(0);
  await context.close();
});

// The checkout form keeps what a customer typed in the page itself, not in the query cache. When the browser's account
// changes in another tab, the next customer must find an empty form in this tab, not the previous customer's delivery details.
test("a checkout form left open in one tab does not show its delivery details to the next customer", async ({
  browser,
}) => {
  const emailB = await existingAccount(browser, "h");
  const emailA = newEmail("i");
  const context = await newPortalContext(browser, "customer");
  const first = await context.newPage();
  await register(first, emailA);
  await first.goto("/checkout");
  await first.getByLabel(/^Recipient name/).fill("Customer A Private Name");
  await first.getByLabel(/^Address/).fill("Private Street 5");
  await first.getByLabel(/^Gift message/).fill("a private note");
  await expect(first.getByLabel(/^Address/)).toHaveValue("Private Street 5");

  // A's session ends for the whole browser and B signs in in a second tab.
  const second = await context.newPage();
  for (const name of sessionCookieNames("customer")) await context.clearCookies({ name });
  await second.goto("/login");
  await signIn(second, emailB);

  await expect(first.getByLabel(/^Recipient name/)).toHaveValue("", { timeout: 15_000 });
  await expect(first.getByLabel(/^Address/)).toHaveValue("");
  await expect(first.getByLabel(/^Gift message/)).toHaveValue("");
  await expect(first.getByText("Customer A Private Name")).toHaveCount(0);
  await context.close();
});

// The florist application form keeps what a seller typed in the page itself. When the browser's seller account changes in
// another tab, the next seller must find an empty form in this tab, not the previous account's business and address details.
test("a florist application form left open in one tab does not show its details to the next seller", async ({
  browser,
}) => {
  const registerSeller = async (page: Page, email: string) => {
    await page.goto("/register");
    await page.getByLabel(/^Email/).fill(email);
    await page.getByLabel(/^Password/).fill(PASSWORD);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page).toHaveURL(/\/seller$/);
  };
  const emailB = newEmail("j");
  const emailA = newEmail("k");
  const other = await newPortalContext(browser, "seller");
  await registerSeller(await other.newPage(), emailB);
  await other.close();

  const context = await newPortalContext(browser, "seller");
  const first = await context.newPage();
  await registerSeller(first, emailA);
  await first.getByLabel(/^Florist name/).fill("Private Florist A");
  await first.getByLabel(/^Address/).fill("Private Street 5");
  await expect(first.getByLabel(/^Address/)).toHaveValue("Private Street 5");

  // A's session ends for the whole browser and B signs in in a second tab.
  const second = await context.newPage();
  for (const name of sessionCookieNames("seller")) await context.clearCookies({ name });
  await second.goto("/login");
  await second.getByLabel(/^Email/).fill(emailB);
  await second.getByLabel(/^Password/).fill(PASSWORD);
  await second.getByRole("button", { name: "Sign in" }).click();
  await expect(second).toHaveURL(/\/seller$/);

  await expect(first.getByLabel(/^Florist name/)).toHaveValue("", { timeout: 15_000 });
  await expect(first.getByLabel(/^Address/)).toHaveValue("");
  await expect(first).toHaveURL(/\/seller$/);
  await expect(first.getByText("Private Florist A")).toHaveCount(0);
  await context.close();
});

// A checkout submitted after the customer's session ended (cookies gone, a real 401 from the BFF): the page says so, offers
// signing in again with a way back to checkout, keeps the customer's own entries editable, and creates nothing.
test("checkout submitted on a dead session asks to sign in again and keeps the entries", async ({
  browser,
}) => {
  const email = newEmail("l");
  const context = await newPortalContext(browser, "customer");
  const page = await context.newPage();
  await register(page, email);
  await page.goto("/checkout");
  await page.getByLabel(/^Recipient name/).fill("Dead Session Recipient");
  await page.getByLabel(/^Recipient phone/).fill("+994 50 000 00 00");
  await page.getByLabel(/^Address/).fill("Fuzuli küç. 5");
  await page.getByLabel(/^District/).fill("Yasamal");
  await page.getByLabel(/^City/).fill("Baku");
  const delivery = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  await page.getByLabel(/^Delivery date/).fill(delivery);

  for (const name of sessionCookieNames("customer")) await context.clearCookies({ name });
  await page.getByRole("button", { name: "Place order" }).click();

  await expect(page.getByRole("alert").filter({ hasText: "Please sign in to do this." })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByLabel(/^Address/)).toHaveValue("Fuzuli küç. 5");
  await expect(page.getByRole("alert").getByRole("link", { name: "My orders" })).toHaveCount(0);
  const signIn = page.getByRole("link", { name: "Sign in again" });
  await expect(signIn).toHaveAttribute("href", /\/login\?next=%2Fcheckout/);
  await signIn.click();
  await expect(page).toHaveURL(/\/login\?next=%2Fcheckout/);
  await context.close();
});
