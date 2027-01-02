import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getMessages, locales, type Locale } from "@/lib/i18n/messages";
import { AdminCategories } from "./AdminCategories";
import { AdminOrderDetail } from "./AdminOrders";
import { AdminOverviewView } from "./AdminOverviewView";
import { AdminShell } from "./AdminShell";
import { AdminShopDetail } from "./AdminShops";
import { AdminSystemStatus } from "./AdminSystemStatus";
import { adminPermissions } from "./permissions";
import {
  ADMIN_PERMISSIONS,
  SUPPORT_PERMISSIONS,
  adminShop,
  asAdmin,
  fetchRouter,
  json,
  me,
  order,
  paged,
  problem,
  testClient,
  wrapWith,
} from "./admin-test-support";

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin",
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => vi.unstubAllGlobals());

const messages = getMessages("en");
const t = messages.admin;
const NUMBER = "CS261222-ABCDEF";

const overviewBody = {
  currency: "AZN",
  shopsByStatus: [
    { status: "PendingApproval", count: 2 },
    { status: "Active", count: 5 },
  ],
  ordersByStatus: [{ status: "Paid", count: 3 }],
  ordersLast7Days: 4,
  orderValue: 1234567.89,
  commissionOnDelivered: 1500,
  refundsDue: 0,
  activeProducts: 9,
  users: 12,
};

describe("permission-aware navigation and actions", () => {
  async function navFor(permissions: string[], roles: string[]) {
    const api = fetchRouter([{ match: /\/me$/, handle: () => json(200, me(roles, permissions)) }]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <AdminShell permission={adminPermissions.overview}>content</AdminShell>);
    await screen.findByText("content");
  }

  it("offers an Administrator every area, including the system status", async () => {
    await navFor(ADMIN_PERMISSIONS, ["Administrator"]);
    for (const label of [
      t.nav.overview,
      t.nav.shops,
      t.nav.orders,
      t.nav.categories,
      t.nav.users,
      t.nav.system,
    ]) {
      expect(screen.getByRole("link", { name: label })).toBeInTheDocument();
    }
  });

  it("offers Support only what Support may read (no shop review, no categories)", async () => {
    await navFor(SUPPORT_PERMISSIONS, ["Support"]);
    for (const label of [t.nav.overview, t.nav.orders, t.nav.users, t.nav.system]) {
      expect(screen.getByRole("link", { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole("link", { name: t.nav.shops })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: t.nav.categories })).not.toBeInTheDocument();
  });

  it("a page whose permission the user lacks (direct route) shows access denied, not its content", async () => {
    const api = fetchRouter([
      { match: /\/me$/, handle: () => json(200, me(["Support"], SUPPORT_PERMISSIONS)) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <AdminShell permission={adminPermissions.categories}>categories</AdminShell>);

    expect(await screen.findByText(t.accessDenied.title)).toBeInTheDocument();
    expect(screen.queryByText("categories")).not.toBeInTheDocument();
  });

  it("the dashboard does not send Support to the shop review list or load orders it may not read", async () => {
    const api = fetchRouter([
      { match: /\/admin\/overview$/, handle: () => json(200, overviewBody) },
      { match: /\/admin\/orders\?/, handle: () => json(200, paged([])) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminOverviewView />, [adminPermissions.overview]));

    await screen.findByText(t.overview.pendingApplications);
    expect(screen.queryByRole("link", { name: t.overview.reviewApplications })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: new RegExp(t.overview.pendingApplications) }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(t.overview.recentOrders)).not.toBeInTheDocument();
    expect(api.count("GET", /\/admin\/orders/)).toBe(0);
  });

  it("the dashboard of an Administrator links to pending applications and has exactly one h1", async () => {
    const api = fetchRouter([
      { match: /\/admin\/overview$/, handle: () => json(200, overviewBody) },
      { match: /\/admin\/orders\?/, handle: () => json(200, paged([])) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminOverviewView />));

    expect(await screen.findByRole("link", { name: t.overview.reviewApplications })).toHaveAttribute(
      "href",
      "/admin/shops?status=PendingApproval",
    );
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByText(/1,234,567\.89/)).toBeInTheDocument();
  });
});

describe("order management", () => {
  const routes = (actions: string[], extra: Parameters<typeof fetchRouter>[0] = []) =>
    fetchRouter([
      {
        match: new RegExp(`/admin/orders/${NUMBER}$`),
        handle: () => json(200, order("PendingPayment", actions)),
      },
      ...extra,
    ]);

  it("Support sees the order and the reason it is read only, with no intervention controls (even if offered)", async () => {
    const api = routes(["record-payment", "cancel"]); // a server that still offered them must not make buttons appear
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminOrderDetail orderNumber={NUMBER} />, SUPPORT_PERMISSIONS));

    expect(await screen.findByText(t.orders.readOnlyNote)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.orders.recordPayment })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.orders.cancelOrder })).not.toBeInTheDocument();
  });

  it("labels the shop's share for an administrator, not as 'Your earnings'", async () => {
    vi.stubGlobal("fetch", routes([]).fn);
    wrapWith(testClient(), asAdmin(<AdminOrderDetail orderNumber={NUMBER} />));

    expect(await screen.findByText(t.orders.shopEarnings)).toBeInTheDocument();
    expect(screen.queryByText(messages.market.seller.earnings)).not.toBeInTheDocument();
  });

  it("records a payment once for repeated submits, says no money was taken, and requires a reference", async () => {
    let settle!: (response: Response) => void;
    const api = routes(
      ["record-payment", "cancel"],
      [
        {
          method: "POST",
          match: /\/record-payment$/,
          handle: () => new Promise<Response>((r) => (settle = r)),
        },
      ],
    );
    vi.stubGlobal("fetch", api.fn);
    const view = wrapWith(testClient(), asAdmin(<AdminOrderDetail orderNumber={NUMBER} />));
    await screen.findByRole("button", { name: t.orders.recordPayment });
    const form = view.container.querySelector("form")!;

    fireEvent.submit(form); // no reference yet
    expect(api.count("POST", /record-payment/)).toBe(0);
    expect(screen.getByText(messages.market.checkout.errors.required)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText(new RegExp(t.orders.paymentReference)), "BANK-1");
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(api.count("POST", /record-payment/)).toBe(1));
    expect(api.calls.find((c) => c.method === "POST")!.body).toEqual({ reference: "BANK-1" });

    await act(async () => settle(json(200, order("Paid", ["cancel"]))));
    expect(await screen.findByText(t.orders.donePaid)).toBeInTheDocument();
    expect(api.count("POST", /record-payment/)).toBe(1);
  });

  it("a refused payment is not reported as done and the order is reloaded", async () => {
    let loads = 0;
    const api = fetchRouter([
      {
        match: new RegExp(`/admin/orders/${NUMBER}$`),
        handle: () =>
          json(
            200,
            ++loads === 1 ? order("PendingPayment", ["record-payment", "cancel"]) : order("Cancelled", []),
          ),
      },
      { method: "POST", match: /record-payment$/, handle: () => problem(422, "order.invalid_transition") },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminOrderDetail orderNumber={NUMBER} />));
    await userEvent.type(await screen.findByLabelText(new RegExp(t.orders.paymentReference)), "BANK-2");

    await userEvent.click(screen.getByRole("button", { name: t.orders.recordPayment }));

    await waitFor(() => expect(loads).toBeGreaterThan(1)); // the order was loaded again
    expect(screen.queryByText(t.orders.donePaid)).not.toBeInTheDocument();
    expect(await screen.findByText(messages.market.common.stateChanged)).toBeInTheDocument();
  });

  it("cancelling names the order, needs a reason, keeps it after a recoverable failure and sends one request", async () => {
    let settle!: (response: Response) => void;
    let posts = 0;
    const api = routes(
      ["record-payment", "cancel"],
      [
        {
          method: "POST",
          match: /\/cancel$/,
          handle: () =>
            ++posts === 1 ? json(500, { status: 500 }) : new Promise<Response>((r) => (settle = r)),
        },
      ],
    );
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminOrderDetail orderNumber={NUMBER} />));
    await userEvent.click(await screen.findByRole("button", { name: t.orders.cancelOrder }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(`Order: ${NUMBER}`)).toBeInTheDocument();

    await userEvent.click(within(dialog).getByRole("button", { name: t.confirm.confirm }));
    expect(within(dialog).getByText(t.confirm.reasonRequired)).toBeInTheDocument();
    expect(posts).toBe(0);

    await userEvent.type(within(dialog).getByRole("textbox"), "Customer called");
    await userEvent.click(within(dialog).getByRole("button", { name: t.confirm.confirm }));
    await waitFor(() => expect(posts).toBe(1));
    expect(
      await within(screen.getByRole("dialog")).findByText(messages.market.common.genericError),
    ).toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).getByRole("textbox")).toHaveValue("Customer called");

    const confirm = within(screen.getByRole("dialog")).getByRole("button", { name: t.confirm.confirm });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(posts).toBe(2));
    await act(async () => settle(json(200, order("Cancelled", []))));
    expect(await screen.findByText(t.orders.doneCancelled)).toBeInTheDocument();
    expect(posts).toBe(2);
  });
});

describe("shop review", () => {
  const shopRoutes = (status: string, extra: Parameters<typeof fetchRouter>[0] = []) =>
    fetchRouter([{ match: /\/admin\/shops\/s1$/, handle: () => json(200, adminShop(status)) }, ...extra]);

  it("names the shop in the decision dialog and sends one decision for repeated confirms", async () => {
    let settle!: (response: Response) => void;
    const api = shopRoutes("PendingApproval", [
      { method: "POST", match: /\/approve$/, handle: () => new Promise<Response>((r) => (settle = r)) },
      { match: /\/admin\/shops\?/, handle: () => json(200, paged([])) },
      { match: /\/admin\/overview$/, handle: () => json(200, overviewBody) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminShopDetail shopId="s1" />));
    await userEvent.click(await screen.findByRole("button", { name: t.shops.actions.approve }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Florist: Gül Evi")).toBeInTheDocument();

    const confirm = within(dialog).getByRole("button", { name: t.confirm.confirm });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(api.count("POST", /approve$/)).toBe(1));

    await act(async () => settle(json(200, adminShop("Active").shop)));
    expect(await screen.findByText(t.shops.results.approve)).toBeInTheDocument();
    expect(api.count("POST", /approve$/)).toBe(1);
  });

  it("a decision on a shop that another administrator already decided is not reported as done", async () => {
    let shopLoads = 0;
    const api = fetchRouter([
      {
        match: /\/admin\/shops\/s1$/,
        handle: () => json(200, adminShop(++shopLoads === 1 ? "PendingApproval" : "Active")),
      },
      { method: "POST", match: /\/reject$/, handle: () => problem(422, "shop.not_pending") },
      { match: /\/admin\/shops\?/, handle: () => json(200, paged([])) },
      { match: /\/admin\/overview$/, handle: () => json(200, overviewBody) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminShopDetail shopId="s1" />));
    await userEvent.click(await screen.findByRole("button", { name: t.shops.actions.reject }));
    await userEvent.type(screen.getByLabelText(t.confirm.reasonLabel), "Missing license");

    await userEvent.click(screen.getByRole("button", { name: t.confirm.confirm }));

    expect(await screen.findByText(messages.market.common.stateChanged)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByText(t.shops.results.reject)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.shops.actions.reject })).not.toBeInTheDocument();
  });

  it("keeps the reason typed for a suspension when the request fails recoverably", async () => {
    const api = shopRoutes("Active", [
      { method: "POST", match: /\/suspend$/, handle: () => json(500, { status: 500 }) },
      { match: /\/admin\/shops\?/, handle: () => json(200, paged([])) },
      { match: /\/admin\/overview$/, handle: () => json(200, overviewBody) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminShopDetail shopId="s1" />));
    await userEvent.click(await screen.findByRole("button", { name: t.shops.actions.suspend }));
    await userEvent.type(screen.getByLabelText(t.confirm.reasonLabel), "Complaints");

    await userEvent.click(screen.getByRole("button", { name: t.confirm.confirm }));

    expect(await screen.findByText(messages.market.common.genericError)).toBeInTheDocument();
    expect(screen.getByLabelText(t.confirm.reasonLabel)).toHaveValue("Complaints");
    expect(screen.queryByText(t.shops.results.suspend)).not.toBeInTheDocument();
  });

  it("refuses an invalid commission rate with the commission message, then saves a valid one once", async () => {
    let settle!: (response: Response) => void;
    const api = shopRoutes("Active", [
      { method: "PUT", match: /\/commission$/, handle: () => new Promise<Response>((r) => (settle = r)) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    const view = wrapWith(testClient(), asAdmin(<AdminShopDetail shopId="s1" />));
    const field = await screen.findByLabelText(new RegExp(t.shops.commission.replace(/[()]/g, "\\$&")));
    await userEvent.type(field, "15000");
    await userEvent.click(screen.getByRole("button", { name: t.shops.commissionSave }));
    expect(await screen.findByText(t.shops.commissionInvalid)).toBeInTheDocument();
    expect(screen.queryByText(messages.market.checkout.errors.required)).not.toBeInTheDocument();
    expect(api.count("PUT", /commission/)).toBe(0);

    await userEvent.clear(field);
    await userEvent.type(field, "1200");
    const form = field.closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(api.count("PUT", /commission/)).toBe(1));
    expect(api.calls.find((c) => c.method === "PUT")!.body).toEqual({ commissionRateBps: 1200 });
    await act(async () => settle(json(200, adminShop("Active", { commissionRateBps: 1200 }).shop)));
    expect(await screen.findByText(t.shops.commissionSaved)).toBeInTheDocument();
    expect(view.container.querySelectorAll("h1")).toHaveLength(1);
  });
});

describe("categories", () => {
  const list = [
    { id: "p1", parentId: null, name: "Flowers", slug: "flowers", sortOrder: 0, isActive: true },
    { id: "c1", parentId: "p1", name: "Roses", slug: "roses", sortOrder: 1, isActive: true },
  ];

  it("keeps the typed name after a duplicate-name refusal and creates once for repeated submits", async () => {
    let posts = 0;
    const api = fetchRouter([
      { match: /\/admin\/categories$/, handle: () => json(200, list) },
      {
        method: "POST",
        match: /\/admin\/categories$/,
        handle: () => (++posts === 1 ? problem(409, "category.exists") : json(201, { ...list[0], id: "n" })),
      },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminCategories />));
    const name = (await screen.findByLabelText(new RegExp(`^${t.categories.name}`))) as HTMLInputElement;
    await userEvent.type(name, "Tulips");
    const form = name.closest("form")!;

    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(await screen.findByText(messages.market.common.categoryExists)).toBeInTheDocument();
    expect(posts).toBe(1);
    expect(name.value).toBe("Tulips");

    fireEvent.submit(form);
    await waitFor(() => expect(posts).toBe(2));
    expect(await screen.findByText(t.categories.saved)).toBeInTheDocument();
    expect(name.value).toBe("");
  });

  it("confirms a saved edit after the editor closes", async () => {
    const api = fetchRouter([
      { match: /\/admin\/categories$/, handle: () => json(200, list) },
      { method: "PUT", match: /\/admin\/categories\/c1$/, handle: () => json(200, list[1]) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminCategories />));
    // Each row's action is named after its row (not just "Edit" repeated).
    await userEvent.click(await screen.findByRole("button", { name: `${t.categories.edit}: Roses` }));
    await userEvent.click(await screen.findByRole("button", { name: t.categories.save }));

    expect(await screen.findByText(t.categories.saved)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.categories.save })).not.toBeInTheDocument();
  });
});

describe("system status", () => {
  const status = (over: Record<string, unknown> = {}) => ({
    serverTimeUtc: "2027-01-02T10:00:00Z",
    database: {
      isReachable: true,
      appliedMigrationCount: 7,
      pendingMigrations: [],
      latestAppliedMigration: "20261201_Init",
      failureCode: null,
      ...over,
    },
  });

  it("reports a ready system only when the database is reachable and nothing is pending", async () => {
    vi.stubGlobal("fetch", fetchRouter([{ match: /system\/status$/, handle: () => json(200, status()) }]).fn);
    wrapWith(testClient(), asAdmin(<AdminSystemStatus />));

    expect(await screen.findByText(t.system.healthy)).toBeInTheDocument();
    expect(screen.getByText(t.system.reachable)).toBeInTheDocument();
    expect(screen.getByText("20261201_Init")).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("asks for attention when migrations are pending or the database is not reachable", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRouter([
        {
          match: /system\/status$/,
          handle: () =>
            json(
              200,
              status({
                isReachable: false,
                pendingMigrations: ["20270101_Next"],
                failureCode: "db.unreachable",
              }),
            ),
        },
      ]).fn,
    );
    wrapWith(testClient(), asAdmin(<AdminSystemStatus />));

    expect(await screen.findByText(t.system.attention)).toBeInTheDocument();
    expect(screen.queryByText(t.system.healthy)).not.toBeInTheDocument();
    expect(screen.getByText(t.system.unreachable)).toBeInTheDocument();
    expect(screen.getByText("20270101_Next")).toBeInTheDocument();
    expect(screen.getByText("db.unreachable")).toBeInTheDocument();
  });

  it("a failed request is shown as unavailable and never as healthy", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRouter([{ match: /system\/status$/, handle: () => json(503, { status: 503 }) }]).fn,
    );
    wrapWith(testClient(), asAdmin(<AdminSystemStatus />));

    expect(await screen.findByText(t.system.unavailable)).toBeInTheDocument();
    expect(screen.queryByText(t.system.healthy)).not.toBeInTheDocument();
    expect(screen.queryByText(t.system.reachable)).not.toBeInTheDocument();
  });
});

describe("administrator localization", () => {
  const keys = [
    "nav.system",
    "shops.commissionInvalid",
    "shops.results.approve",
    "shops.results.reject",
    "shops.results.suspend",
    "shops.results.reinstate",
    "confirm.shopLabel",
    "confirm.orderLabel",
    "orders.shopEarnings",
    "orders.donePaid",
    "orders.doneCancelled",
    "orders.readOnlyNote",
    "system.title",
    "system.healthy",
    "system.attention",
    "system.unavailable",
  ];
  const pick = (locale: Locale, path: string) =>
    path
      .split(".")
      .reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], getMessages(locale).admin) as string;

  it.each(locales)("%s has every new administrator text, with the placeholders English has", (locale) => {
    for (const key of keys) {
      const value = pick(locale, key);
      expect(typeof value === "string" && value.trim().length > 3, `${locale}:${key}`).toBe(true);
      expect(value.match(/\{\w+\}/g) ?? [], `${locale}:${key}`).toEqual(
        pick("en", key).match(/\{\w+\}/g) ?? [],
      );
      if (locale !== "en") expect(value, `${locale}:${key} is translated`).not.toBe(pick("en", key));
    }
  });

  it.each(locales)("%s: the commission and category refusals have their own text", (locale) => {
    const m = getMessages(locale);
    expect(m.market.common.categoryExists.length).toBeGreaterThan(5);
    expect(m.admin.shops.commissionInvalid).not.toBe(m.market.checkout.errors.required);
  });
});
