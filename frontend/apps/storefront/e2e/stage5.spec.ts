import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { PORTAL_URLS, newPortalContext, newPortalPage, type PortalName } from "./portals";

// Stage 5: localization persistence, image handling, responsive layout and accessibility for all three roles.
// Full stack (storefront → BFF → API → PostgreSQL); enable like marketplace.spec.ts. Data is created through the BFF as the
// respective user (cookies + same-origin header of THAT portal's origin), the checks themselves run in the UI. The customer,
// florist and administrator each use their own portal origin.
test.skip(
  !process.env.E2E_FULL_STACK || !process.env.E2E_ADMIN_EMAIL || !process.env.E2E_ADMIN_PASSWORD,
  "Requires the API, PostgreSQL and an administrator account.",
);

const PASSWORD = "correct-horse-battery";
const label = (text: string) => new RegExp(`^${text}( \\*)?$`);

/** A real 1×1 PNG, so the browser can decode what the platform stored. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** The origin each page belongs to, so a BFF call carries the Origin its own portal expects (CSRF check). */
const pageOrigins = new WeakMap<Page, string>();
const bffHeadersOf = (page: Page) => ({ origin: pageOrigins.get(page) ?? PORTAL_URLS.customer });

async function newPage(browser: Browser, portal: PortalName = "customer", locale = "en"): Promise<Page> {
  const page = await newPortalPage(browser, portal, locale);
  pageOrigins.set(page, PORTAL_URLS[portal]);
  return page;
}

async function register(page: Page, email: string, home: RegExp = /\/account$/) {
  await page.goto("/register");
  await page.getByLabel(label("Email")).fill(email);
  await page.getByLabel(label("Password")).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(home);
}

async function login(page: Page, email: string, password: string, home: RegExp = /\/account$/) {
  await page.goto("/login");
  await page.getByLabel(label("Email")).fill(email);
  await page.getByLabel(label("Password")).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(home);
}

async function bff<T>(
  page: Page,
  method: "POST" | "PUT",
  path: string,
  data?: unknown,
  headers = {},
): Promise<T> {
  const response = await page.request.fetch(`/api/bff${path}`, {
    method,
    headers: { ...bffHeadersOf(page), ...headers },
    ...(data === undefined ? {} : { data }),
  });
  expect(response.ok(), `${method} ${path} → ${response.status()} ${await response.text()}`).toBe(true);
  return (await response.json()) as T;
}

interface World {
  seller: Page;
  customer: Page;
  admin: Page;
  visitor: Page;
  shopId: string;
  shopSlug: string;
  productId: string;
  productName: string;
  imageUrl: string;
  orderNumber: string;
  pendingShopId: string;
}

let world: World;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  const marker = Date.now().toString(36);
  const seller = await newPage(browser, "seller");
  const customer = await newPage(browser, "customer");
  const admin = await newPage(browser, "admin");
  const visitor = await newPage(browser, "customer");

  await register(seller, `s5.seller.${marker}@example.com`, /\/seller$/);
  await register(customer, `s5.customer.${marker}@example.com`);
  await login(admin, process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!, /\/admin$/);

  const shop = await bff<{ id: string; slug: string }>(seller, "POST", "/v1/shops", {
    name: `S5 Florist ${marker}`,
    description: "Fresh flowers",
    contactEmail: `s5.shop.${marker}@example.com`,
    contactPhone: "+994 12 000 00 00",
    addressLine: "Nizami küç. 1",
    district: "Nasimi",
    city: "Baku",
    postalCode: "AZ1000",
  });
  await bff(admin, "POST", `/v1/admin/shops/${shop.id}/approve`);

  // A second florist whose application stays pending, so the administrator screens show a real application awaiting review.
  const applicant = await newPage(browser, "seller");
  await register(applicant, `s5.applicant.${marker}@example.com`, /\/seller$/);
  const pendingShop = await bff<{ id: string }>(applicant, "POST", "/v1/shops", {
    name: `S5 Applicant ${marker}`,
    description: "Waiting for review",
    contactEmail: `s5.applicant.shop.${marker}@example.com`,
    contactPhone: "+994 12 000 00 01",
    addressLine: "Nizami küç. 2",
    district: "Nasimi",
    city: "Baku",
    postalCode: "AZ1000",
  });
  await applicant.context().close();

  const categories = await (await seller.request.get("/api/bff/v1/categories")).json();
  const roses = categories.find((c: { slug: string }) => c.slug === "guller");
  const uploaded = await seller.request.post(`/api/bff/v1/my/shops/${shop.id}/images`, {
    headers: bffHeadersOf(seller),
    multipart: { file: { name: "gul.png", mimeType: "image/png", buffer: PNG } },
  });
  expect(uploaded.status(), await uploaded.text()).toBe(201);
  const image = (await uploaded.json()) as { url: string };

  const productName = `S5 Roses ${marker}`;
  const product = await bff<{ id: string }>(seller, "POST", `/v1/my/shops/${shop.id}/products`, {
    categoryId: roses.id,
    name: productName,
    description: "Red roses",
    price: 1234.5,
    stockQuantity: 10,
    images: [{ url: image.url, altText: "Red roses in a vase" }],
  });
  // A second product without any image exercises the fallback card.
  await bff(seller, "POST", `/v1/my/shops/${shop.id}/products`, {
    categoryId: roses.id,
    name: `S5 No image ${marker}`,
    price: 20,
    stockQuantity: 3,
    images: [],
  });
  // A third one points at an external host that does not resolve: the card must show the fallback, not a broken icon.
  await bff(seller, "POST", `/v1/my/shops/${shop.id}/products`, {
    categoryId: roses.id,
    name: `S5 Broken ${marker}`,
    price: 30,
    stockQuantity: 3,
    images: [{ url: "https://images.invalid/none.jpg", altText: null }],
  });

  await bff(customer, "PUT", `/v1/cart/items/${product.id}`, { quantity: 2 });
  const tomorrow = new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const checkout = await bff<{ orders: { orderNumber: string }[] }>(
    customer,
    "POST",
    "/v1/checkout",
    {
      recipientName: "Aysel Mammadova",
      recipientPhone: "+994 50 000 00 00",
      addressLine: "Fuzuli küç. 5",
      district: "Yasamal",
      city: "Baku",
      postalCode: null,
      deliveryDate: tomorrow,
      giftMessage: null,
    },
    { "Idempotency-Key": `s5-${marker}` },
  );
  // Put one more item in the cart so the cart page has content.
  await bff(customer, "PUT", `/v1/cart/items/${product.id}`, { quantity: 1 });

  world = {
    seller,
    customer,
    admin,
    visitor,
    shopId: shop.id,
    shopSlug: shop.slug,
    productId: product.id,
    productName,
    imageUrl: image.url,
    orderNumber: checkout.orders[0]!.orderNumber,
    pendingShopId: pendingShop.id,
  };
});

test.afterAll(async () => {
  for (const page of [world?.seller, world?.customer, world?.admin, world?.visitor])
    await page?.context().close();
});

// ---- Localization ---------------------------------------------------------------------------------------------

test("language: Azerbaijani by default, switching persists across navigation and reload", async ({
  browser,
}) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "az");

  await page.getByLabel("Dil").selectOption("tr");
  await expect(page.locator("html")).toHaveAttribute("lang", "tr");
  await page.goto("/products");
  await expect(page.locator("html")).toHaveAttribute("lang", "tr");
  await expect(page.getByRole("heading", { level: 1, name: "Ürünler" })).toBeVisible();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "tr");

  await page.getByLabel("Dil").selectOption("en");
  await page.goto("/shops");
  await expect(page.getByRole("heading", { level: 1, name: "Florists" })).toBeVisible();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  await page.getByLabel("Language").selectOption("az");
  await expect(page.getByRole("navigation", { name: "Əsas menyu" })).toBeVisible();
  await context.close();
});

test("language: customer-facing pages show no untranslated English in Azerbaijani and Turkish", async ({
  browser,
}) => {
  const english =
    /\b(Add to cart|Sign in|In stock|Out of stock|Loading|Try again|Search|Florists|Products|Sort|Apply|Language)\b/;
  for (const locale of ["az", "tr"]) {
    const page = await newPage(browser, "customer", locale);
    for (const path of ["/", "/products", "/shops", `/products/${world.productId}`, "/login", "/register"]) {
      await page.goto(path);
      // Names of florists/products are user data; compare only the page chrome (header, headings, buttons, labels).
      const text = await page.locator("header, footer, h1, h2, label, button, a[href^='/']").allInnerTexts();
      const offending = text.filter((t) => english.test(t) && !t.includes(world.productName));
      expect(offending, `${locale} ${path}`).toEqual([]);
    }
    await page.context().close();
  }
});

test("money and dates use Azerbaijani conventions in the market locale", async ({ browser }) => {
  const page = await newPage(browser, "customer", "az");
  await page.goto(`/products/${world.productId}`);
  // 1234.5 AZN → "1.234,50 ₼" (Node ICU on the server render).
  await expect(page.getByText(/1\.234,50\s?₼/).first()).toBeVisible();
  await page.context().close();
});

test("@real-browser Azerbaijani money and dates render correctly in real Chrome (client-side rendering)", async ({
  browser,
}) => {
  const page = await newPage(browser, "customer", "az");
  // The cart and order list are client components: their text is produced by the browser itself, not by the server.
  // Chrome's own "az" Intl data is incomplete ("AZN 1,234.50", "2026 M10 14"), so the app formats az itself.
  const cookies = await world.customer.context().cookies();
  await page.context().addCookies(cookies.filter((cookie) => cookie.name !== "cicek_locale"));

  await page.goto("/cart");
  await expect(page.getByText(/1\.234,50\s₼/).first()).toBeVisible();
  await expect(page.getByText(/AZN\s?1,234/)).toHaveCount(0);

  await page.goto("/account/orders");
  const created = page
    .getByRole("cell")
    .filter({ hasText: /^\d{1,2} (yan|fev|mar|apr|may|iyn|iyl|avq|sen|okt|noy|dek) \d{4}, \d{2}:\d{2}$/ });
  await expect(created.first()).toBeVisible();
  await expect(page.getByText(/\d{4} M\d+ \d+/)).toHaveCount(0);

  // Server-rendered pages agree with the client-rendered ones.
  await page.goto(`/products/${world.productId}`);
  await expect(page.getByText(/1\.234,50\s₼/).first()).toBeVisible();
  await page.context().close();
});

// ---- Images ---------------------------------------------------------------------------------------------------

test("uploaded images are delivered publicly and cached; missing and broken images show a fallback", async () => {
  const visitor = world.visitor;
  await visitor.goto(`/products/${world.productId}`);
  const main = visitor.getByRole("img", { name: "Red roses in a vase" });
  await expect(main).toBeVisible();
  expect(await main.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);

  const response = await visitor.request.get(world.imageUrl);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("image/png");
  expect(response.headers()["cache-control"]).toContain("immutable");
  expect(response.headers()["x-content-type-options"]).toBe("nosniff");

  // Cards: the product without an image and the one with an unreachable host both fall back to the placeholder.
  await visitor.goto(`/shops/${world.shopSlug}`);
  await expect(visitor.getByText("No image").first()).toBeVisible();
  await expect
    .poll(async () => visitor.getByText("No image").count(), { timeout: 15_000 })
    .toBeGreaterThanOrEqual(2);
  await expect(visitor.locator("img[src='https://images.invalid/none.jpg']")).toHaveCount(0);
});

test("a florist uploads an image in the product form; invalid files are refused with a localized message", async () => {
  const seller = world.seller;
  await seller.goto(`/seller/shops/${world.shopId}/products/${world.productId}`);
  await expect(seller.getByRole("img", { name: "Red roses in a vase" })).toBeVisible();

  // Wrong content with an image name: the platform decides from the bytes.
  await seller.getByTestId("image-file-input").setInputFiles({
    name: "not-really.png",
    mimeType: "image/png",
    buffer: Buffer.from("<script>alert(1)</script>"),
  });
  await expect(seller.getByText("Only JPEG, PNG or WebP images are accepted.")).toBeVisible();

  // A real image is added, previewed and removable.
  await seller
    .getByTestId("image-file-input")
    .setInputFiles({ name: "second.png", mimeType: "image/png", buffer: PNG });
  // The preview exists once the upload finished; its accessible name is the alt text. Wait for that before asserting
  // anything about the finished state (a negative check made earlier can pass before the upload even completes).
  await expect(seller.getByRole("img", { name: "Image 2" })).toBeVisible();
  // The alt text is the preview's accessible name, never visible text. The screen-reader-only label
  // "Image description (optional) — Image 2" legitimately contains the words, so only a whole-text match counts.
  await expect(seller.getByText("Image 2", { exact: true })).toHaveCount(0);
  await seller.getByRole("button", { name: "Move earlier" }).last().click();
  await seller.getByRole("button", { name: "Save" }).click();
  await expect(seller.getByText("Saved.")).toBeVisible();

  // The shop image is uploaded from the profile editor and appears on the public shop page.
  await seller.goto(`/seller/shops/${world.shopId}`);
  await seller
    .getByTestId("shop-image-input")
    .setInputFiles({ name: "shop.png", mimeType: "image/png", buffer: PNG });
  await expect(seller.getByRole("button", { name: "Remove image" })).toBeVisible();
  await seller.getByRole("button", { name: "Save" }).click();
  await expect(seller.getByText("Details saved.")).toBeVisible();
});

// ---- Responsive layout + accessibility ----------------------------------------------------------------------------

const viewports = [
  { name: "390", width: 390, height: 844 },
  { name: "430", width: 430, height: 932 },
  { name: "768", width: 768, height: 1024 },
  { name: "1280", width: 1280, height: 800 },
] as const;

type Role = "visitor" | "customer" | "seller" | "admin";
const pages: { role: Role; path: (w: World) => string; name: string }[] = [
  { role: "visitor", path: () => "/", name: "home" },
  { role: "visitor", path: () => "/products", name: "products" },
  { role: "visitor", path: (w) => `/products/${w.productId}`, name: "product-detail" },
  { role: "visitor", path: () => "/shops", name: "shops" },
  { role: "visitor", path: (w) => `/shops/${w.shopSlug}`, name: "shop-detail" },
  { role: "visitor", path: () => "/login", name: "login" },
  { role: "customer", path: () => "/cart", name: "cart" },
  { role: "customer", path: () => "/account/orders", name: "customer-orders" },
  { role: "customer", path: (w) => `/account/orders/${w.orderNumber}`, name: "customer-order-detail" },
  { role: "customer", path: () => "/account", name: "account" },
  { role: "customer", path: () => "/checkout", name: "checkout" },
  { role: "seller", path: () => "/seller", name: "seller-home" },
  { role: "seller", path: (w) => `/seller/shops/${w.shopId}`, name: "seller-dashboard" },
  { role: "seller", path: (w) => `/seller/shops/${w.shopId}/products`, name: "seller-products" },
  {
    role: "seller",
    path: (w) => `/seller/shops/${w.shopId}/products/${w.productId}`,
    name: "seller-product-form",
  },
  { role: "seller", path: (w) => `/seller/shops/${w.shopId}/orders`, name: "seller-orders" },
  {
    role: "seller",
    path: (w) => `/seller/shops/${w.shopId}/orders/${w.orderNumber}`,
    name: "seller-order-detail",
  },
  { role: "admin", path: () => "/admin", name: "admin-overview" },
  { role: "admin", path: () => "/admin/shops", name: "admin-shops" },
  { role: "admin", path: (w) => `/admin/shops/${w.shopId}`, name: "admin-shop-detail" },
  { role: "admin", path: () => "/admin/orders", name: "admin-orders" },
  { role: "admin", path: (w) => `/admin/orders/${w.orderNumber}`, name: "admin-order-detail" },
  { role: "admin", path: () => "/admin/categories", name: "admin-categories" },
  { role: "admin", path: () => "/admin/users", name: "admin-users" },
  { role: "admin", path: () => "/admin/system", name: "admin-system" },
  { role: "admin", path: () => "/admin/shops?status=PendingApproval", name: "admin-pending-applications" },
  { role: "admin", path: (w) => `/admin/shops/${w.pendingShopId}`, name: "admin-pending-shop-detail" },
];

/**
 * Pages captured as review screenshots when E2E_SCREENSHOT_DIR is set (customer, seller and administrator shells). CI uploads
 * them as an artifact of a PUBLIC repository: keep this list to pages that show only this suite's synthetic data, and review
 * the rendered result before adding a page.
 */
const SCREENSHOT_PAGES: ReadonlySet<string> = new Set([
  "home",
  "products",
  "product-detail",
  "shops",
  "shop-detail",
  "cart",
  "checkout",
  "customer-orders",
  "customer-order-detail",
  "account",
  "login",
  "seller-home",
  "seller-dashboard",
  "seller-products",
  "seller-product-form",
  "seller-orders",
  "seller-order-detail",
  "admin-overview",
  "admin-shops",
  "admin-shop-detail",
  "admin-orders",
  "admin-order-detail",
  "admin-categories",
  "admin-users",
  "admin-system",
  "admin-pending-applications",
  "admin-pending-shop-detail",
]);

test("the administrator system status page is served and reports a ready database on the fresh stack", async () => {
  const admin = world.admin;
  await admin.goto("/admin/system");
  await expect(admin.getByRole("heading", { level: 1, name: "System status" })).toBeVisible();
  await expect(admin.getByText("Database and migrations ready")).toBeVisible();
  await expect(admin.getByText("Needs attention")).toHaveCount(0);
});

test("no page overflows horizontally at 390, 430, 768 and 1280 px (customer, florist, administrator)", async () => {
  test.setTimeout(240_000);
  const overflowing: string[] = [];
  for (const viewport of viewports) {
    for (const entry of pages) {
      const page = world[entry.role];
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(entry.path(world));
      await page.waitForLoadState("networkidle");
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      if (scrollWidth > innerWidth + 1)
        overflowing.push(`${entry.name}@${viewport.name}: ${scrollWidth}>${innerWidth}`);
      // A product name must keep a readable column next to the quantity and price controls (not squeezed to a few letters).
      if (entry.name === "cart") {
        const box = await page.getByRole("link", { name: world.productName }).first().boundingBox();
        if (!box || box.width < 120)
          overflowing.push(`cart product name@${viewport.name}: width ${box?.width}`);
      }
      // Review screenshots for the designer: only the shells and a few representative pages, only on a phone and a desktop
      // width, only with the synthetic data of this suite. Nothing else is ever written to the directory.
      if (
        process.env.E2E_SCREENSHOT_DIR &&
        SCREENSHOT_PAGES.has(entry.name) &&
        (viewport.name === "390" || viewport.name === "1280")
      ) {
        await page.screenshot({
          path: `${process.env.E2E_SCREENSHOT_DIR}/${test.info().project.name}-${entry.name}-${viewport.name}.png`,
          fullPage: true,
        });
      }
    }
  }
  expect(overflowing).toEqual([]);
});

/**
 * 320 px is the narrowest width the customer screens changed in M4.2 are held to. The general overflow test above keeps its
 * four widths; this one adds the narrowest phone for the customer purchase journey (catalogue with an active filter, product,
 * cart, checkout, order) and checks that the primary controls are real touch targets. Selectors are language independent.
 */
test("the customer purchase screens fit 320 px and their primary controls are touch targets", async () => {
  test.setTimeout(120_000);
  const page = world.customer;
  await page.setViewportSize({ width: 320, height: 640 });
  const overflowing: string[] = [];
  const screens = [
    { name: "products-filtered", path: "/products?q=no-such-product-320&inStock=true" },
    { name: "product-detail", path: `/products/${world.productId}` },
    { name: "cart", path: "/cart" },
    { name: "checkout", path: "/checkout" },
    { name: "order-detail", path: `/account/orders/${world.orderNumber}` },
  ];
  const heights: Record<string, number> = {};
  for (const screen of screens) {
    await page.goto(screen.path);
    await page.waitForLoadState("networkidle");
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    if (scrollWidth > innerWidth + 1) overflowing.push(`${screen.name}@320: ${scrollWidth}>${innerWidth}`);

    const control =
      screen.name === "products-filtered"
        ? page.locator('form[action="/products"] a[href="/products"]').first()
        : screen.name === "checkout"
          ? page.locator('main form button[type="submit"]').first()
          : screen.name === "cart"
            ? page.locator("main select").first()
            : null;
    if (control) {
      await expect(control).toBeVisible();
      heights[screen.name] = (await control.boundingBox())!.height;
    }
  }
  expect(overflowing).toEqual([]);
  for (const [name, height] of Object.entries(heights)) expect(height, name).toBeGreaterThanOrEqual(43.5);
  // Later tests share this page: give it back its desktop viewport.
  await page.setViewportSize({ width: 1280, height: 800 });
});

/**
 * The florist screens held to 320 px (M4.3): home, dashboard, products, product form, orders and an order. Primary controls
 * (the shop navigation links and the first form submit button) must be touch targets; selectors are language independent.
 */
test("the florist screens fit 320 px and their navigation is touch friendly", async () => {
  test.setTimeout(120_000);
  const page = world.seller;
  await page.setViewportSize({ width: 320, height: 640 });
  const overflowing: string[] = [];
  const screens = [
    { name: "seller-home", path: "/seller" },
    { name: "seller-dashboard", path: `/seller/shops/${world.shopId}` },
    { name: "seller-products", path: `/seller/shops/${world.shopId}/products` },
    { name: "seller-product-form", path: `/seller/shops/${world.shopId}/products/${world.productId}` },
    { name: "seller-orders", path: `/seller/shops/${world.shopId}/orders` },
    { name: "seller-order-detail", path: `/seller/shops/${world.shopId}/orders/${world.orderNumber}` },
  ];
  const heights: Record<string, number> = {};
  for (const screen of screens) {
    await page.goto(screen.path);
    await page.waitForLoadState("networkidle");
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    if (scrollWidth > innerWidth + 1) overflowing.push(`${screen.name}@320: ${scrollWidth}>${innerWidth}`);
    if (screen.name === "seller-products") {
      const link = page.locator(`main nav a[href="/seller/shops/${world.shopId}/orders"]`).first();
      await expect(link).toBeVisible();
      heights[screen.name] = (await link.boundingBox())!.height;
    }
    if (screen.name === "seller-product-form") {
      const submit = page.locator('main form button[type="submit"]').first();
      await expect(submit).toBeVisible();
      heights[screen.name] = (await submit.boundingBox())!.height;
    }
  }
  expect(overflowing).toEqual([]);
  for (const [name, height] of Object.entries(heights)) expect(height, name).toBeGreaterThanOrEqual(43.5);
  await page.setViewportSize({ width: 1280, height: 800 });
});
test("the mobile menu opens, exposes its state and closes with Escape", async () => {
  const page = world.visitor;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Menu" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(
    page.getByRole("navigation", { name: "Main menu" }).getByRole("link", { name: "Products" }),
  ).toBeHidden();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("navigation", { name: "Main menu" }).getByRole("link", { name: "Products" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("tables reflow into labelled cards on a phone and stay tables on desktop", async () => {
  const admin = world.admin;
  await admin.setViewportSize({ width: 390, height: 844 });
  await admin.goto("/admin/shops");
  const header = admin.locator("thead").first();
  await expect(admin.getByRole("cell").first()).toBeVisible();
  // On a phone the header row is visually hidden (the labels move into each card via data-label) ...
  await expect(header).toHaveCSS("position", "absolute");
  await expect(admin.getByRole("cell").nth(1)).toHaveAttribute("data-label", /.+/);
  // ... and on desktop it is a normal table header again.
  await admin.setViewportSize({ width: 1280, height: 800 });
  await expect(header).toHaveCSS("position", "static");
});

test("axe: no serious or critical accessibility violations on any audited page and viewport", async () => {
  test.setTimeout(300_000);
  const problems: string[] = [];
  let audited = 0;
  for (const viewport of [viewports[0], viewports[3]]) {
    for (const entry of pages) {
      const page = world[entry.role];
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(entry.path(world));
      await page.waitForLoadState("networkidle");
      const results = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze();
      expect(results.passes.length, `axe ran on ${entry.name}`).toBeGreaterThan(5); // the audit really executed
      audited += 1;
      for (const violation of results.violations) {
        if (violation.impact !== "serious" && violation.impact !== "critical") {
          console.log(`axe note ${entry.name}@${viewport.name} ${violation.id} (${violation.impact})`);
        }
        if (violation.impact === "serious" || violation.impact === "critical") {
          problems.push(
            `${entry.name}@${viewport.name} ${violation.id} (${violation.impact}): ${violation.nodes
              .slice(0, 2)
              .map((n) => n.target.join(" "))
              .join(" | ")}`,
          );
        }
      }
    }
  }
  console.log(`axe audited ${audited} page/viewport combinations`);
  expect(problems).toEqual([]);
});

// ---- Support (read-only back office) and administrator account transitions, real browser ---------------------------
// The Support account exists only in the isolated end-to-end stack (deploy/scripts/e2e-stack.sh): no privileged account can
// be registered, and the production provisioning path is untouched. Effective permissions of Support: system.status.read,
// orders.read, admin.overview.read and users.read.

const SUPPORT_EMAIL = process.env.E2E_SUPPORT_EMAIL ?? "";
/** In CI the Support account must exist (a missing one is a failure, never a silent skip); locally the scenarios may be skipped. */
function requireSupportAccount() {
  if (SUPPORT_EMAIL) return;
  if (process.env.CI)
    throw new Error(
      "E2E_SUPPORT_EMAIL is not set: the end-to-end stack did not provide the Support account.",
    );
  test.skip(true, "Requires the Support account of the end-to-end stack.");
}
const SUPPORT_PASSWORD = process.env.E2E_SUPPORT_PASSWORD ?? "";
const READ_ONLY_NOTE = "With your role you can view orders but not change them.";

async function shot(page: Page, name: string, viewport: { width: number; height: number }, path?: string) {
  if (!process.env.E2E_SCREENSHOT_DIR) return;
  await page.setViewportSize(viewport);
  if (path) await page.goto(path);
  await page.waitForLoadState("networkidle");
  await page.screenshot({
    path: `${process.env.E2E_SCREENSHOT_DIR}/${test.info().project.name}-${name}-${viewport.width}.png`,
    fullPage: true,
  });
}

test("Support sees the read-only back office only: orders, overview, users and system status, with no intervention", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  requireSupportAccount();
  const support = await newPage(browser, "admin");
  await login(support, SUPPORT_EMAIL, SUPPORT_PASSWORD, /\/admin$/);

  const nav = support.getByRole("navigation", { name: "Administration" });
  for (const name of ["Overview", "Orders", "Users", "System status"])
    await expect(nav.getByRole("link", { name })).toBeVisible();
  for (const name of ["Florists", "Categories"]) await expect(nav.getByRole("link", { name })).toHaveCount(0);
  // The dashboard offers no shop-review link to an account that may not review shops.
  await expect(support.getByRole("link", { name: "Review applications" })).toHaveCount(0);
  await shot(support, "support-overview", { width: 390, height: 844 });
  await shot(support, "support-overview", { width: 1280, height: 800 });

  await support.goto(`/admin/orders/${world.orderNumber}`);
  await expect(support.getByText(READ_ONLY_NOTE)).toBeVisible();
  await expect(support.getByLabel(label("Payment reference"))).toHaveCount(0);
  await expect(support.getByRole("button", { name: "Record payment manually" })).toHaveCount(0);
  await expect(support.getByRole("button", { name: "Cancel order" })).toHaveCount(0);
  await shot(support, "support-order-detail", { width: 390, height: 844 });
  await shot(support, "support-order-detail", { width: 1280, height: 800 });

  await support.goto("/admin/users");
  await expect(support.getByRole("heading", { level: 1, name: "Users" })).toBeVisible();
  await support.goto("/admin/system");
  await expect(support.getByText("Database and migrations ready")).toBeVisible();

  // A route the role may not use shows access denied, and the API refuses the mutation whatever the page offers.
  await support.goto("/admin/categories");
  await expect(support.getByText("Access denied")).toBeVisible();
  await shot(support, "support-access-denied", { width: 390, height: 844 });
  // Positive control first: the same session CAN read what its role allows (so the refusals below are about the role, not a
  // broken session, origin or CSRF check).
  const headers = bffHeadersOf(support);
  const readable = [
    "/api/bff/v1/admin/overview",
    "/api/bff/v1/admin/users?page=1&pageSize=5",
    "/api/bff/v1/admin/orders?page=1&pageSize=5",
    `/api/bff/v1/admin/orders/${world.orderNumber}`,
  ];
  for (const path of readable) {
    const answer = await support.request.fetch(path, { headers });
    expect(answer.status(), path).toBe(200);
  }
  const before = (await (
    await support.request.fetch(`/api/bff/v1/admin/orders/${world.orderNumber}`, { headers })
  ).json()) as {
    status: string;
    availableActions: string[];
  };
  expect(before.availableActions).toEqual([]);

  // Mutations with valid bodies are refused for the role (403), never for a validation reason.
  const mutations: { method: "POST" | "PUT"; path: string; data: unknown }[] = [
    { method: "POST", path: `/api/bff/v1/admin/orders/${world.orderNumber}/cancel`, data: { reason: "x" } },
    {
      method: "POST",
      path: `/api/bff/v1/admin/orders/${world.orderNumber}/record-payment`,
      data: { reference: "x" },
    },
    {
      method: "POST",
      path: "/api/bff/v1/admin/categories",
      data: { name: "Not allowed", parentId: null, sortOrder: 0 },
    },
  ];
  for (const mutation of mutations) {
    const refused = await support.request.fetch(mutation.path, {
      method: mutation.method,
      headers,
      data: mutation.data,
    });
    expect(refused.status(), mutation.path).toBe(403);
  }
  for (const path of ["/api/bff/v1/admin/shops", `/api/bff/v1/admin/shops/${world.pendingShopId}`]) {
    expect((await support.request.fetch(path, { headers })).status(), path).toBe(403);
  }
  // Nothing changed behind the refusals.
  const after = (await (
    await support.request.fetch(`/api/bff/v1/admin/orders/${world.orderNumber}`, { headers })
  ).json()) as {
    status: string;
    availableActions: string[];
  };
  expect(after).toMatchObject({ status: before.status, availableActions: [] });
  await support.context().close();
});

test("after Administrator signs out and Support signs in on the same tab, nothing the Administrator typed or opened is left", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  requireSupportAccount();
  const page = await newPage(browser, "admin");
  await login(page, process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!, /\/admin$/);
  await page.goto(`/admin/orders/${world.orderNumber}`);
  await page.getByLabel(label("Payment reference")).fill("ADMIN-ONLY-REFERENCE");
  await page.getByRole("button", { name: "Cancel order" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("dialog").getByRole("textbox").fill("admin private reason");
  await shot(page, "admin-cancel-dialog", { width: 390, height: 844 });
  await shot(page, "admin-cancel-dialog", { width: 1280, height: 800 });

  // The open dialog makes the page behind it inert, so the real Sign out control is used from a second tab of the same
  // session; the first tab's dialog must go with the session. Everything after the navigation below only proves that a fresh
  // load as Support shows Support's view; the in-place (no reload) guarantee is the next test.
  const second = await page.context().newPage();
  await second.goto("/admin");
  await second.getByRole("button", { name: "Sign out" }).click();
  await expect(second).toHaveURL(/\/login/);
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15_000 });
  await page.goto("/login");
  await expect(page.getByText("ADMIN-ONLY-REFERENCE")).toHaveCount(0);
  await login(page, SUPPORT_EMAIL, SUPPORT_PASSWORD, /\/admin$/);
  await page.goto(`/admin/orders/${world.orderNumber}`);

  await expect(page.getByText(READ_ONLY_NOTE)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByLabel(label("Payment reference"))).toHaveCount(0);
  await expect(page.locator('input[value="ADMIN-ONLY-REFERENCE"], textarea')).toHaveCount(0);
  await expect(page.getByText("admin private reason")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Categories" })).toHaveCount(0);
  await page.context().close();
});

test("when the administrator's session ends (cookies gone) and Support signs in in another tab, the first tab shows neither the open form nor the dialog, without reloading", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  requireSupportAccount();
  const context = await newPortalContext(browser, "admin");
  const page = await context.newPage();
  pageOrigins.set(page, PORTAL_URLS.admin);
  await login(page, process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!, /\/admin$/);
  await page.goto(`/admin/orders/${world.orderNumber}`);
  await page.getByLabel(label("Payment reference")).fill("EXPIRED-SESSION-REFERENCE");

  // The cancel dialog is open with a typed reason on this page (it is never reloaded below).
  await page.getByRole("button", { name: "Cancel order" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("dialog").getByRole("textbox").fill("EXPIRED-SESSION-REASON");

  // The session ends underneath the open page (as on expiry), and Support signs in from another tab of the same browser.
  for (const name of ["cicek_admin_at", "cicek_admin_rt"]) await context.clearCookies({ name });
  const other = await context.newPage();
  pageOrigins.set(other, PORTAL_URLS.admin);
  await login(other, SUPPORT_EMAIL, SUPPORT_PASSWORD, /\/admin$/);

  // The first tab, with no navigation of its own, drops the administrator's form and dialog and shows Support's read-only view.
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByLabel(label("Payment reference"))).toHaveCount(0);
  await expect(page.getByText(READ_ONLY_NOTE)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("EXPIRED-SESSION-REFERENCE")).toHaveCount(0);
  await expect(page.getByText("EXPIRED-SESSION-REASON")).toHaveCount(0);
  await expect(page.locator('input[value="EXPIRED-SESSION-REFERENCE"], textarea')).toHaveCount(0);
  await context.close();
});

test("signing out in one administrator tab leads the other tab away and leaves none of its private form", async ({
  browser,
}) => {
  const context = await newPortalContext(browser, "admin");
  const first = await context.newPage();
  pageOrigins.set(first, PORTAL_URLS.admin);
  await login(first, process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!, /\/admin$/);
  const second = await context.newPage();
  await second.goto(`/admin/orders/${world.orderNumber}`);
  await second.getByLabel(label("Payment reference")).fill("SECOND-TAB-REFERENCE");

  await first.getByRole("button", { name: "Sign out" }).click();

  // The other tab loses the session: the order form and what was typed in it are gone, and it offers signing in again.
  await expect(second.getByLabel(label("Payment reference"))).toHaveCount(0, { timeout: 15_000 });
  await expect(second.getByText("Access denied")).toBeVisible();
  await expect(second.getByText("SECOND-TAB-REFERENCE")).toHaveCount(0);
  await context.close();
});

/**
 * 320 px is the narrowest phone width the back office is held to: the whole administrator workflow must fit without
 * page-level overflow, the consequential dialog must fit the viewport, and the navigation control must be a touch target.
 */
test("the administrator workflow fits 320 px: pages, navigation control and the cancellation dialog", async () => {
  test.setTimeout(120_000);
  const page = world.admin;
  await page.setViewportSize({ width: 320, height: 640 });
  const overflowing: string[] = [];
  const screens = [
    ["admin-overview", "/admin"],
    ["admin-pending-applications", "/admin/shops?status=PendingApproval"],
    ["admin-pending-shop-detail", `/admin/shops/${world.pendingShopId}`],
    ["admin-orders", "/admin/orders"],
    ["admin-order-detail", `/admin/orders/${world.orderNumber}`],
    ["admin-categories", "/admin/categories"],
    ["admin-users", "/admin/users"],
    ["admin-system", "/admin/system"],
  ] as const;
  for (const [name, path] of screens) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    if (scrollWidth > innerWidth + 1) overflowing.push(`${name}@320: ${scrollWidth}>${innerWidth}`);
    if (process.env.E2E_SCREENSHOT_DIR && ["admin-overview", "admin-order-detail"].includes(name))
      await page.screenshot({
        path: `${process.env.E2E_SCREENSHOT_DIR}/${test.info().project.name}-${name}-320.png`,
        fullPage: true,
      });
  }
  expect(overflowing).toEqual([]);

  const menu = page.getByRole("button", { name: "Menu" });
  const menuBox = await menu.boundingBox();
  expect(menuBox!.height).toBeGreaterThanOrEqual(40);

  await page.goto(`/admin/orders/${world.orderNumber}`);
  await page.getByRole("button", { name: "Cancel order" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320 + 1);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(640 + 1);
  await expect(dialog.getByRole("button", { name: "Confirm" })).toBeVisible();
  // The page behind the dialog is inert: nothing outside it takes focus or clicks.
  await expect(page.locator("[inert]").first()).toBeAttached();
  await expect(dialog.locator("xpath=ancestor-or-self::*[@inert]")).toHaveCount(0);
  await page.screenshot({
    path: process.env.E2E_SCREENSHOT_DIR
      ? `${process.env.E2E_SCREENSHOT_DIR}/${test.info().project.name}-admin-cancel-dialog-320.png`
      : test.info().outputPath("dialog-320.png"),
  });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("[inert]")).toHaveCount(0);
});

/**
 * The back office in all three languages: the document language, the translated headings and navigation, and no page-level
 * overflow at 320 px (the translated labels are the longest in Azerbaijani and Turkish).
 */
const adminLocales = [
  { locale: "az", ordersTitle: "Sifarişlər", systemTitle: "Sistem vəziyyəti", ordersNav: "Sifarişlər" },
  { locale: "tr", ordersTitle: "Siparişler", systemTitle: "Sistem durumu", ordersNav: "Siparişler" },
  { locale: "en", ordersTitle: "Orders", systemTitle: "System status", ordersNav: "Orders" },
] as const;

for (const entry of adminLocales) {
  test(`the administrator back office renders in ${entry.locale} and fits 320 px`, async ({ browser }) => {
    test.setTimeout(90_000);
    const page = await newPage(browser, "admin", entry.locale);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto("/login");
    await page.locator('input[type="email"]').fill(process.env.E2E_ADMIN_EMAIL!);
    await page.locator('input[type="password"]').fill(process.env.E2E_ADMIN_PASSWORD!);
    await page.locator('button[type="submit"]').click();
    await expect(page).toHaveURL(/\/admin$/);
    await expect(page.locator("html")).toHaveAttribute("lang", entry.locale);

    const overflowing: string[] = [];
    for (const path of ["/admin", "/admin/orders", "/admin/system", "/admin/categories"]) {
      await page.goto(path);
      await page.waitForLoadState("networkidle");
      await expect(page.locator("html")).toHaveAttribute("lang", entry.locale);
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      if (scrollWidth > innerWidth + 1)
        overflowing.push(`${entry.locale} ${path}: ${scrollWidth}>${innerWidth}`);
      if (path === "/admin/orders")
        await expect(page.getByRole("heading", { level: 1, name: entry.ordersTitle })).toBeVisible();
      if (path === "/admin/system")
        await expect(page.getByRole("heading", { level: 1, name: entry.systemTitle })).toBeVisible();
    }
    expect(overflowing).toEqual([]);
    // At this width the navigation is display:none behind the (only) disclosure button; opening it must reveal the
    // translated link inside the administration navigation landmark.
    const menu = page.locator("button[aria-controls][aria-expanded]");
    await expect(menu).toHaveCount(1);
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByRole("navigation").getByRole("link", { name: entry.ordersNav, exact: true }),
    ).toBeVisible();
    await shot(page, `admin-overview-${entry.locale}`, { width: 320, height: 640 }, "/admin");
    await page.context().close();
  });
}

// An error state captured for review: an order number that does not exist (the customer sees a plain "not found", no data).
test("a customer opening an order that does not exist sees a not-found state", async () => {
  const page = world.customer;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/account/orders/NO-SUCH-ORDER");
  await expect(page.getByText("Order not found")).toBeVisible();
  await shot(page, "customer-order-not-found", { width: 390, height: 844 });
});
