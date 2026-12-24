import { expect, test, type Page } from "@playwright/test";
import { PORTAL_URLS, newPortalContext, newPortalPage, type PortalName } from "./portals";

// Full stack, three portal origins: what the separation guarantees end to end. Account admission (who may sign in where)
// and route ownership (which portal serves which URL) are verified separately: a refused account shows a sign-in error and
// no session; a foreign route is a plain 404 before any account is looked at.
test.skip(
  !process.env.E2E_FULL_STACK ||
    !process.env.E2E_ADMIN_EMAIL ||
    !process.env.E2E_ADMIN_PASSWORD ||
    !process.env.E2E_API_URL,
  "Requires the full stack, an administrator account and the API address.",
);

const PASSWORD = "correct-horse-battery";
const label = (text: string) => new RegExp(`^${text}( \\*)?$`);
const API = process.env.E2E_API_URL ?? "";
const HOME: Record<PortalName, RegExp> = { customer: /\/account$/, seller: /\/seller$/, admin: /\/admin$/ };

let counter = 0;
const uniqueEmail = (prefix: string) => `${prefix}.${Date.now().toString(36)}.${counter++}@example.com`;

async function fillCredentials(page: Page, email: string, password: string) {
  await page.getByLabel(label("Email")).fill(email);
  await page.getByLabel(label("Password")).fill(password);
}

async function register(page: Page, portal: PortalName, email: string) {
  await page.goto("/register");
  await fillCredentials(page, email, PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(HOME[portal]);
}

async function signIn(page: Page, portal: PortalName, email: string, password = PASSWORD) {
  await page.goto("/login");
  await fillCredentials(page, email, password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(HOME[portal]);
}

/** A refused sign-in: the form shows its error, the page stays on /login and the portal issued no cookie at all. */
async function expectRefusedSignIn(page: Page, email: string, password: string) {
  await page.goto("/login");
  await fillCredentials(page, email, password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator('div[role="alert"]')).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
  expect(
    (await page.context().cookies()).filter(
      (cookie) => cookie.name.startsWith("cicek_") && cookie.name !== "cicek_locale",
    ),
  ).toEqual([]);
}

const sessionCookies = async (page: Page, origin: string) =>
  (await page.context().cookies(origin))
    .map((cookie) => cookie.name)
    .filter((name) => name !== "cicek_locale")
    .sort();

test("one account holds independent customer and florist sessions; signing out of one leaves the other", async ({
  browser,
}) => {
  const email = uniqueEmail("both");
  const customer = await newPortalPage(browser, "customer");
  const seller = await newPortalPage(browser, "seller");

  await register(customer, "customer", email);
  // The very same account (an ordinary Customer) is admitted by the florist portal, which issues its own session.
  await signIn(seller, "seller", email);

  // Separate origins, separate cookie names, separate cookie jars: nothing of one portal is visible to the other.
  expect(await sessionCookies(customer, PORTAL_URLS.customer)).toEqual([
    "cicek_customer_at",
    "cicek_customer_rt",
  ]);
  expect(await sessionCookies(seller, PORTAL_URLS.seller)).toEqual(["cicek_seller_at", "cicek_seller_rt"]);
  expect(await sessionCookies(customer, PORTAL_URLS.seller)).toEqual([]);
  expect(await sessionCookies(seller, PORTAL_URLS.customer)).toEqual([]);

  // A browser that happens to hold both (one shared jar) still keeps them apart: the seller origin never receives the
  // customer cookies and the other way round.
  const shared = await newPortalContext(browser, "customer");
  await shared.addCookies(await customer.context().cookies(PORTAL_URLS.customer));
  await shared.addCookies(await seller.context().cookies(PORTAL_URLS.seller));
  expect(
    (await shared.cookies(PORTAL_URLS.seller))
      .map((cookie) => cookie.name)
      .filter((n) => n !== "cicek_locale")
      .sort(),
  ).toEqual(["cicek_seller_at", "cicek_seller_rt"]);
  await shared.close();

  await seller.getByRole("button", { name: "Sign out" }).click();
  await expect(seller).toHaveURL(/\/login/);
  await seller.goto("/seller");
  await expect(seller).toHaveURL(/\/login/);

  // The customer session is untouched.
  await customer.goto("/account");
  await expect(customer.getByText(email)).toBeVisible();
  expect(await sessionCookies(customer, PORTAL_URLS.customer)).toEqual([
    "cicek_customer_at",
    "cicek_customer_rt",
  ]);

  await customer.context().close();
  await seller.context().close();
});

test("the administrator account is refused at the customer and florist portals, and each foreign route is a plain 404", async ({
  browser,
}) => {
  const customer = await newPortalPage(browser, "customer");
  const seller = await newPortalPage(browser, "seller");
  const admin = await newPortalPage(browser, "admin");
  const email = process.env.E2E_ADMIN_EMAIL!;
  const password = process.env.E2E_ADMIN_PASSWORD!;

  // Account admission: a backoffice account is not admitted by the customer or the florist portal.
  await expectRefusedSignIn(customer, email, password);
  await expectRefusedSignIn(seller, email, password);
  // ...and is admitted by the administrator portal.
  await signIn(admin, "admin", email, password);
  expect(await sessionCookies(admin, PORTAL_URLS.admin)).toEqual(["cicek_admin_at", "cicek_admin_rt"]);

  // Route ownership (a different mechanism, checked on its own): foreign routes answer 404 whoever is signed in.
  for (const [page, paths] of [
    [admin, ["/account", "/cart", "/seller", "/products"]],
    [customer, ["/admin", "/admin/users", "/seller"]],
    [seller, ["/admin", "/account", "/cart"]],
  ] as const) {
    for (const path of paths) {
      expect((await page.goto(path))?.status(), `${page.url()} ${path}`).toBe(404);
    }
  }
  // The BFF allow-list is per portal too: the administrator portal does not forward customer operations.
  const probe = await admin.request.get("/api/bff/v1/cart");
  expect(probe.status()).toBe(404);

  await customer.context().close();
  await seller.context().close();
  await admin.context().close();
});

test("private pages redirect anonymous visitors to sign in on the portal that owns them", async ({
  browser,
}) => {
  for (const [portal, paths] of [
    ["customer", ["/account", "/cart"]],
    ["seller", ["/seller"]],
    ["admin", ["/admin", "/admin/users"]],
  ] as const) {
    const page = await newPortalPage(browser, portal);
    for (const path of paths) {
      await page.goto(path);
      await expect(page, `${portal} ${path}`).toHaveURL(
        new RegExp(`/login\\?next=${encodeURIComponent(path)}$`),
      );
    }
    await page.context().close();
  }
});

test("each portal has its own shell; seller and administrator pages are marked noindex, public storefront pages are not", async ({
  browser,
}) => {
  const shells = [
    ["seller", "Seller portal"],
    ["admin", "Administration portal"],
  ] as const;
  for (const [portal, portalLabel] of shells) {
    const page = await newPortalPage(browser, portal);
    const response = await page.goto("/login");
    // Crawler signals only (never an access control): the header and the page metadata agree.
    expect(response?.headers()["x-robots-tag"], `${portal} header`).toBe("noindex, nofollow");
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
    await expect(page.locator("header").getByText(portalLabel)).toBeVisible();
    await expect(page.locator("main#main")).toHaveCount(1);
    // The skip link is the first stop of the keyboard, and the current page is announced in the navigation.
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
    if (portal === "seller") {
      await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute(
        "aria-current",
        "page",
      );
    }
    await page.context().close();
  }

  const customer = await newPortalPage(browser, "customer");
  const products = await customer.goto("/products");
  expect(products?.headers()["x-robots-tag"]).toBeUndefined();
  await expect(customer.locator('meta[name="robots"]')).toHaveCount(0);
  await customer.goto("/login");
  await expect(customer.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  await expect(customer.getByRole("navigation", { name: "Main menu" })).toBeVisible();
  await customer.context().close();
});

test("an ordinary account is refused at the administrator portal", async ({ browser }) => {
  const customer = await newPortalPage(browser, "customer");
  const email = uniqueEmail("ordinary");
  await register(customer, "customer", email);
  const admin = await newPortalPage(browser, "admin");
  await expectRefusedSignIn(admin, email, PASSWORD);
  // Registration does not exist on the administrator portal.
  expect((await admin.goto("/register"))?.status()).toBe(404);
  await customer.context().close();
  await admin.context().close();
});

test("cookies of the removed combined portal and of the pre-portal names are never credentials and are expired at sign-in", async ({
  browser,
}) => {
  const email = uniqueEmail("legacy");
  const setup = await newPortalPage(browser, "customer");
  await register(setup, "customer", email);
  // Real, valid tokens of this account (read here only to plant them under the dead names): if the BFF ever read a legacy
  // cookie as a credential, the protected page below would open instead of redirecting.
  const issued = await setup.context().cookies(PORTAL_URLS.customer);
  const realAccess = issued.find((cookie) => cookie.name === "cicek_customer_at")!.value;
  const realRefresh = issued.find((cookie) => cookie.name === "cicek_customer_rt")!.value;
  await setup.context().close();

  const page = await newPortalPage(browser, "customer");
  const host = new URL(PORTAL_URLS.customer).hostname;
  const legacy = ["cicek_all_at", "cicek_all_rt", "cicek_at", "cicek_rt"];
  await page.context().addCookies(
    legacy.map((name) => ({
      name,
      value: name.endsWith("_at") ? realAccess : realRefresh,
      domain: host,
      path: "/",
      httpOnly: true,
      sameSite: "Lax" as const,
    })),
  );

  // They grant nothing: a protected page still sends the visitor to sign in, and no session cookie appears.
  await page.goto("/account");
  await expect(page).toHaveURL(/\/login/);
  expect((await sessionCookies(page, PORTAL_URLS.customer)).filter((name) => !legacy.includes(name))).toEqual(
    [],
  );

  // Signing in issues the portal's own cookies and expires the legacy ones.
  await signIn(page, "customer", email);
  expect(await sessionCookies(page, PORTAL_URLS.customer)).toEqual([
    "cicek_customer_at",
    "cicek_customer_rt",
  ]);
  await page.context().close();
});

test.describe("direct API calls: a credential is bound to the portal it was issued for", () => {
  async function apiLogin(request: Page["request"], portal: PortalName, email: string, password = PASSWORD) {
    return request.post(`${API}/api/v1/auth/login`, {
      data: { email, password, portal },
      failOnStatusCode: false,
    });
  }

  test("a customer credential is refused at seller and administrator endpoints, and cannot be refreshed at another portal", async ({
    browser,
    request,
  }) => {
    const email = uniqueEmail("api");
    const owner = await newPortalPage(browser, "customer");
    await register(owner, "customer", email);

    const login = await apiLogin(request, "customer", email);
    expect(login.status()).toBe(200);
    const { accessToken, refreshToken } = (await login.json()) as {
      accessToken: string;
      refreshToken: string;
    };
    const bearer = { Authorization: `Bearer ${accessToken}` };

    // Wrong portal for the endpoint: refused as such (not as an ordinary permission failure) at administrator and florist endpoints.
    for (const path of ["/api/v1/admin/overview", "/api/v1/admin/users", "/api/v1/my/shops"]) {
      const response = await request.get(`${API}${path}`, { headers: bearer, failOnStatusCode: false });
      expect(response.status(), path).toBe(403);
      expect(await response.text(), path).toContain("auth.portal_forbidden");
    }
    // The same credential still works where it belongs.
    expect((await request.get(`${API}/api/v1/me`, { headers: bearer })).status()).toBe(200);

    // A refresh token presented to another portal is refused, and it is not consumed by the attempt.
    for (const portal of ["seller", "admin"] as const) {
      const wrong = await request.post(`${API}/api/v1/auth/refresh`, {
        data: { refreshToken, portal },
        failOnStatusCode: false,
      });
      expect(wrong.status(), portal).toBe(401);
      expect(await wrong.text(), portal).toContain("auth.invalid_refresh_token");
    }
    const right = await request.post(`${API}/api/v1/auth/refresh`, {
      data: { refreshToken, portal: "customer" },
      failOnStatusCode: false,
    });
    expect(right.status()).toBe(200);

    // The API itself refuses a request that names no portal or an unknown one.
    for (const portal of [undefined, "all", "storefront"]) {
      const bad = await request.post(`${API}/api/v1/auth/login`, {
        data: { email, password: PASSWORD, ...(portal === undefined ? {} : { portal }) },
        failOnStatusCode: false,
      });
      expect(bad.status(), String(portal)).toBe(400);
    }
    await owner.context().close();
  });

  test("the administrator and an ordinary account are refused by the API at the wrong portal before any credential is issued", async ({
    browser,
    request,
  }) => {
    const owner = await newPortalPage(browser, "customer");
    const email = uniqueEmail("api2");
    await register(owner, "customer", email);

    for (const portal of ["customer", "seller"] as const) {
      const refused = await apiLogin(
        request,
        portal,
        process.env.E2E_ADMIN_EMAIL!,
        process.env.E2E_ADMIN_PASSWORD!,
      );
      expect(refused.status(), portal).toBe(401);
      expect(await refused.text()).not.toContain("accessToken");
    }
    const ordinaryAtAdmin = await apiLogin(request, "admin", email);
    expect(ordinaryAtAdmin.status()).toBe(401);
    expect(await ordinaryAtAdmin.text()).not.toContain("accessToken");
    // Admitted combinations still sign in.
    expect(
      (
        await apiLogin(request, "admin", process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!)
      ).status(),
    ).toBe(200);
    expect((await apiLogin(request, "seller", email)).status()).toBe(200);
    await owner.context().close();
  });
});
