import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Full stack: browser → BFF → ASP.NET Core API → PostgreSQL. What happens when the access token runs out.
test.skip(!process.env.E2E_FULL_STACK, "Requires the API and PostgreSQL (set E2E_FULL_STACK=1).");

const PASSWORD = "correct-horse-battery";
const REFRESH = "/api/auth/refresh";

let registrations = 0;

async function register(page: Page): Promise<string> {
  const email = `session.${Date.now()}.${registrations++}@example.com`;
  await page.goto("/register");
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByText(email)).toBeVisible();
  return email;
}

/** What the browser does when the access token's lifetime is over: the cookie is simply gone. */
const expireAccessToken = (context: BrowserContext) => context.clearCookies({ name: "cicek_all_at" });

const sessionCookie = async (context: BrowserContext, name: "cicek_all_at" | "cicek_all_rt") =>
  (await context.cookies()).find((cookie) => cookie.name === name);

/** Counts renewal calls, and those that really rotated the tokens (only a rotation sets cookies). */
function watchRenewals(context: BrowserContext) {
  const seen = { calls: 0, rotations: 0 };
  context.on("response", async (response) => {
    if (new URL(response.url()).pathname !== REFRESH) return;
    seen.calls++;
    if (response.status() === 204 && (await response.headerValue("set-cookie"))) seen.rotations++;
  });
  return seen;
}

/** The seller page loads the visitor's shops and the signed-in user: two independent requests that need a session. */
const sellerData = (page: Page) =>
  Promise.all(
    ["/api/bff/v1/my/shops", "/api/bff/v1/me"].map((path) =>
      page.waitForResponse((r) => new URL(r.url()).pathname === path && r.status() === 200),
    ),
  );

async function reloadSeller(page: Page) {
  const data = sellerData(page);
  await page.reload();
  await data;
}

/** Opens the seller page and waits for its data, so that no request of it is still on the way afterwards. */
async function openSeller(page: Page) {
  const data = sellerData(page);
  await page.goto("/seller");
  await data;
}

test("the requests of one page share one renewal and the user stays signed in", async ({ page, context }) => {
  await register(page);
  await openSeller(page);
  const renewals = watchRenewals(context);

  await expireAccessToken(context);
  await reloadSeller(page);

  await expect.poll(() => renewals.rotations).toBe(1);
  expect(await sessionCookie(context, "cicek_all_rt")).toBeDefined();
  await expect(page).toHaveURL(/\/seller$/);
});

test("several tabs renew only once, and can do so again later", async ({ page, context }) => {
  const email = await register(page);
  const tabs = [page, await context.newPage(), await context.newPage()];
  for (const tab of tabs) await openSeller(tab);
  const renewals = watchRenewals(context);

  await expireAccessToken(context);
  await Promise.all(tabs.map(reloadSeller));
  await expect.poll(() => renewals.rotations).toBe(1);

  await expireAccessToken(context);
  await Promise.all(tabs.map(reloadSeller));
  await expect.poll(() => renewals.rotations).toBe(2);

  await page.goto("/account");
  await expect(page.getByText(email)).toBeVisible();
});

test("an answer that arrives after the session was already renewed does not rotate again", async ({
  page,
  context,
}) => {
  await register(page);
  await openSeller(page);
  const renewals = watchRenewals(context);
  await expireAccessToken(context);

  // Hold back the refusal of one request until the other one has renewed the session and succeeded.
  const otherSucceeded = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/bff/v1/me" && r.status() === 200,
  );
  let held = false;
  await page.route("**/api/bff/v1/my/shops", async (route) => {
    if (held) return route.continue();
    held = true;
    const refusal = await route.fetch();
    await otherSucceeded;
    await route.fulfill({ response: refusal });
  });
  await reloadSeller(page);

  await expect.poll(() => renewals.calls).toBe(2);
  expect(renewals.rotations).toBe(1);
});

test("opening a protected deep link with an expired access token works", async ({ page, context }) => {
  await register(page);
  await expireAccessToken(context);

  const orders = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/bff/v1/me/orders" && r.status() === 200,
  );
  await page.goto("/account/orders");
  await orders;

  await expect(page).toHaveURL(/\/account\/orders$/);
});

test("one browser's renewal does not touch another browser's session", async ({ page, context, browser }) => {
  await register(page);
  const otherContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const other = await otherContext.newPage();
  await other.context().addCookies((await context.cookies()).filter((c) => c.name === "cicek_locale"));
  const otherEmail = await register(other);
  const before = (await sessionCookie(otherContext, "cicek_all_rt"))!.value;

  await expireAccessToken(context);
  await openSeller(page);
  await page.goto("/account");

  expect((await sessionCookie(otherContext, "cicek_all_rt"))!.value).toBe(before);
  await other.goto("/account");
  await expect(other.getByText(otherEmail)).toBeVisible();
  await otherContext.close();
});

test("replaying a consumed refresh token ends that whole session", async ({ page, context }) => {
  const email = await register(page);
  const consumed = (await sessionCookie(context, "cicek_all_rt"))!;
  await expireAccessToken(context);
  await page.goto("/account");
  await expect(page.getByText(email)).toBeVisible();
  const current = (await sessionCookie(context, "cicek_all_rt"))!;
  expect(current.value).not.toBe(consumed.value);

  await context.addCookies([consumed]);
  await expireAccessToken(context);
  await page.goto("/account");
  await expect(page).toHaveURL(/\/login/);

  // The successor was revoked with the family.
  await context.addCookies([current]);
  await page.goto("/account");
  await expect(page).toHaveURL(/\/login/);
});

test("signing out while another tab is renewing leaves the browser signed out", async ({ page, context }) => {
  await register(page);
  const other = await context.newPage();
  const order: string[] = [];
  context.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/auth/logout") order.push("sign-out sent");
  });
  let renewalAnswered = false;
  context.on("response", (response) => {
    if (new URL(response.url()).pathname === REFRESH) renewalAnswered = true;
  });
  // Events of two pages reach the test in no guaranteed order, so the order is recorded where it is decided: the
  // renewal is held here (a slow renewal) and noted just before it is let through, which the sign-out can only follow.
  await context.route(`**${REFRESH}`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    order.push("renewal released");
    await route.continue();
  });

  await expireAccessToken(context);
  const renewing = other.waitForRequest((r) => new URL(r.url()).pathname === REFRESH);
  await other.goto("/seller");
  await renewing;
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/$/);

  expect(order).toEqual(["renewal released", "sign-out sent"]);
  await expect.poll(() => renewalAnswered).toBe(true);
  expect(await sessionCookie(context, "cicek_all_rt")).toBeUndefined();
  expect(await sessionCookie(context, "cicek_all_at")).toBeUndefined();
  await other.goto("/account");
  await expect(other).toHaveURL(/\/login/);
});

// Playwright can only stand in for the BFF's answer here (the BFF's own call to the API is covered by the route's unit
// tests), so these two prove what the browser does with each kind of answer.
test("a sign-out the server could not confirm still ends the session here, and says so once", async ({
  page,
  context,
}) => {
  await register(page);
  await context.route("**/api/auth/logout", async (route) => {
    // What the real route does on this answer: the session cookies are removed, then the problem is returned.
    // Only the session cookies: clearing the language cookie too would switch the page to the market default language.
    await context.clearCookies({ name: "cicek_all_at" });
    await context.clearCookies({ name: "cicek_all_rt" });
    await route.fulfill({
      status: 503,
      contentType: "application/problem+json",
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify({ status: 503, code: "session.logout_unconfirmed" }),
    });
  });

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/$/);

  const notice = page.getByRole("status").filter({ hasText: "could not confirm" });
  await expect(notice).toBeVisible();
  await page.reload();
  await expect(page.getByText("could not confirm")).toHaveCount(0);
  await page.goto("/account");
  await expect(page).toHaveURL(/\/login/);
});

test("a sign-out that never reached the BFF keeps the user signed in and says so", async ({
  page,
  context,
}) => {
  const email = await register(page);
  await context.route("**/api/auth/logout", (route) => route.abort("failed"));

  await page.getByRole("button", { name: "Sign out" }).click();

  await expect(page.getByText("you are still signed in", { exact: false })).toBeVisible();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByText(email)).toBeVisible();
  expect(await sessionCookie(context, "cicek_all_rt")).toBeDefined();
});

test("reloading the page while it is renewing does not sign the user out", async ({ page, context }) => {
  // Every interrupted renewal makes the next holder of the session lock wait up to ABANDONED_RENEWAL_MS (5 s) for its
  // answer. Three rounds with two loads each can therefore legitimately spend 3 x 2 x 5 s = 30 s waiting, which is the
  // whole default budget; the budget below is that worst case plus the time the test needs without any waiting.
  test.setTimeout(30_000 + 3 * 2 * 5_000);
  const email = await register(page);
  await openSeller(page);

  for (let round = 0; round < 3; round++) {
    await expireAccessToken(context);
    const renewing = page.waitForRequest((r) => new URL(r.url()).pathname === REFRESH);
    await page.reload();
    await renewing;
    await reloadSeller(page); // interrupts whatever the previous load still had under way
  }

  await page.goto("/account");
  await expect(page.getByText(email)).toBeVisible();
});

test("where tabs cannot be coordinated, the user signs in again instead of risking a replay", async ({
  page,
  context,
}) => {
  await context.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
  await register(page);
  const renewals = watchRenewals(context);

  await expireAccessToken(context);
  await page.goto("/account");

  await expect(page).toHaveURL(/\/login/);
  expect(renewals.calls).toBe(0);
});

test("one browser served by two storefront processes stays signed in", async ({ page, context }) => {
  const second = process.env.E2E_SECOND_BASE_URL;
  test.skip(!second, "Requires a second storefront process (E2E_SECOND_BASE_URL).");
  const secondPort = new URL(second!).port;
  const email = await register(page);
  await openSeller(page);
  const servedBy = new Set<string>();
  // Counted from what the process really answered: a re-routed response does not expose its cookies to page events.
  let rotations = 0;
  let turn = 0;
  await context.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    // Renewals go to the second process; data requests alternate between the two.
    if (url.pathname === REFRESH || turn++ % 2 === 1) url.port = secondPort;
    servedBy.add(url.port);
    const response = await route.fetch({ url: url.toString() });
    if (
      url.pathname === REFRESH &&
      response.headersArray().some((h) => h.name.toLowerCase() === "set-cookie")
    ) {
      rotations++;
    }
    await route.fulfill({ response });
  });

  for (let round = 1; round <= 2; round++) {
    const before = (await sessionCookie(context, "cicek_all_rt"))!.value;
    await expireAccessToken(context);
    await reloadSeller(page);
    expect(rotations).toBe(round);
    expect((await sessionCookie(context, "cicek_all_rt"))!.value).not.toBe(before);
  }

  expect(servedBy.size).toBe(2);
  await page.goto("/account");
  await expect(page.getByText(email)).toBeVisible();
});
