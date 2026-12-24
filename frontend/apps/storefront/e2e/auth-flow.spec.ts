import { expect, test } from "@playwright/test";

// Full stack: storefront → BFF → ASP.NET Core API → PostgreSQL. Enabled with E2E_FULL_STACK=1.
test.skip(!process.env.E2E_FULL_STACK, "Requires the API and PostgreSQL (set E2E_FULL_STACK=1).");

test("register, view account, sign out", async ({ page, context }) => {
  const email = `e2e.${Date.now()}@example.com`;

  await page.goto("/register");
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill("correct-horse-battery");
  await page.getByRole("button", { name: "Create account" }).click();

  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByText(email)).toBeVisible();

  // This origin is the customer portal, so its cookies are cicek_customer_at / cicek_customer_rt. Neither the pre-portal names
  // nor the removed combined-portal names (cicek_all_*) are ever issued.
  const session = (await context.cookies()).filter(
    (c) => c.name === "cicek_customer_at" || c.name === "cicek_customer_rt",
  );
  expect(session).toHaveLength(2);
  expect(
    (await context.cookies()).filter((c) => /^cicek_(at|rt|all_at|all_rt|seller_|admin_)/.test(c.name)),
  ).toHaveLength(0);
  expect(session.every((c) => c.httpOnly && c.sameSite === "Lax")).toBe(true);
  expect(await page.evaluate(() => document.cookie)).not.toContain("cicek_customer_at");

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/account");
  await expect(page).toHaveURL(/\/login/);
});

test("after signing in, only destinations inside the application are followed", async ({ page, baseURL }) => {
  const email = `e2e.redirect.${Date.now()}@example.com`;
  const appOrigin = new URL(baseURL!).origin;

  async function submit(path: string, button: string) {
    await page.goto(path);
    await page.getByLabel(/^Email/).fill(email);
    await page.getByLabel(/^Password/).fill("correct-horse-battery");
    await page.getByRole("button", { name: button }).click();
  }

  async function signOut() {
    await page.goto("/account");
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/$/);
  }

  // A destination that a browser would resolve to another host is replaced by the account page.
  await submit(`/register?next=${encodeURIComponent("/\t/elsewhere.invalid/")}`, "Create account");
  await expect(page).toHaveURL(`${appOrigin}/account`);
  await signOut();

  // A legitimate internal destination, including its query, is still followed.
  await submit(`/login?next=${encodeURIComponent("/account/orders?ref=signin")}`, "Sign in");
  await expect(page).toHaveURL(`${appOrigin}/account/orders?ref=signin`);
  await signOut();

  await submit(`/login?next=${encodeURIComponent("//elsewhere.invalid/")}`, "Sign in");
  await expect(page).toHaveURL(`${appOrigin}/account`);
});
