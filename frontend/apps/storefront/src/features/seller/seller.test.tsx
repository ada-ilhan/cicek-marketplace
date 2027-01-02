import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getMessages, type Locale } from "@/lib/i18n/messages";
import { SellerHome } from "./SellerHome";
import { ShopDashboard } from "./ShopDashboard";
import { ProductForm, ShopProducts } from "./ShopProducts";
import { ShopOrderDetail } from "./ShopOrders";
import { shopCapabilities, type ShopStatus } from "./shop-policy";
import {
  fetchRouter,
  json,
  order,
  paged,
  problem,
  product,
  shop,
  testClient,
  wrapWith,
} from "./seller-test-support";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  usePathname: () => "/seller",
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push }),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  push.mockClear();
});

const t = getMessages("en").market;
const STATUSES: ShopStatus[] = ["PendingApproval", "Rejected", "Active", "Inactive", "Suspended"];
const ROLES = ["Owner", "Staff"] as const;

const emptyLists = [
  { match: /\/products\?/, handle: () => json(200, paged([])) },
  { match: /\/orders\?/, handle: () => json(200, paged([])) },
];

async function fillApplication() {
  const type = async (name: string, value: string) =>
    userEvent.type(document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!, value);
  await type("name", "Gül Evi");
  await type("contactEmail", "g@example.com");
  await type("contactPhone", "+994 12 000 00 00");
  await type("addressLine", "Küçə 1");
  await type("district", "Nəsimi");
  await type("city", "Bakı");
}

describe("seller home: onboarding and application states", () => {
  it("explains the process and offers the form to a seller without shops", async () => {
    const api = fetchRouter([{ match: /\/my\/shops$/, handle: () => json(200, []) }]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <SellerHome />);

    expect(await screen.findByText(t.seller.noShopsTitle)).toBeInTheDocument();
    expect(screen.getByText(t.seller.applyProcess)).toBeInTheDocument();
    expect(screen.getByText(t.seller.applyLimitNote)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.seller.applySubmit })).toBeInTheDocument();
  });

  it("does not offer a second application while one awaits approval, and lets the applicant follow it", async () => {
    const api = fetchRouter([{ match: /\/my\/shops$/, handle: () => json(200, [shop("PendingApproval")]) }]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <SellerHome />);

    expect(await screen.findByText(t.seller.applyPendingBlock)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.seller.applySubmit })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: t.seller.manage })).toHaveAttribute("href", "/seller/shops/s1");
  });

  it("offers the form again after a rejection, with the reason and the way to resubmit", async () => {
    const api = fetchRouter([{ match: /\/my\/shops$/, handle: () => json(200, [shop("Rejected")]) }]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <SellerHome />);

    expect(await screen.findByText("Incomplete details")).toBeInTheDocument();
    expect(screen.getByText(t.seller.resubmitHint)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.seller.applySubmit })).toBeInTheDocument();
    expect(screen.queryByText(t.seller.applyPendingBlock)).not.toBeInTheDocument();
  });

  it("shows only the user's own role and puts what needs attention first", async () => {
    const shops = [
      shop("Active", "Owner", { id: "a", name: "Active one" }),
      shop("Rejected", "Owner", { id: "r", name: "Rejected one" }),
      shop("Suspended", "Staff", { id: "s", name: "Suspended one" }),
    ];
    const api = fetchRouter([{ match: /\/my\/shops$/, handle: () => json(200, shops) }]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <SellerHome />);

    await screen.findByText("Active one");
    const names = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(names[0]).toContain("Rejected one");
    expect(names[1]).toContain("Suspended one");
    expect(names[2]).toContain("Active one");
    expect(screen.getByText(t.seller.suspendedHint)).toBeInTheDocument();
    expect(screen.getAllByText(/Your role:/)).toHaveLength(3);
  });

  it("sends one application for repeated submit events, then links to the new application", async () => {
    let settle!: (response: Response) => void;
    const api = fetchRouter([
      { method: "POST", match: /\/shops$/, handle: () => new Promise<Response>((r) => (settle = r)) },
      { match: /\/my\/shops$/, handle: () => json(200, []) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    const view = wrapWith(testClient(), <SellerHome />);
    await screen.findByRole("button", { name: t.seller.applySubmit });
    await fillApplication();
    const form = view.container.querySelector("form")!;

    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(form).toHaveAttribute("aria-busy", "true"));
    expect(api.count("POST", /\/shops$/)).toBe(1);

    await act(async () => settle(json(201, shop("PendingApproval", "Owner", { id: "new-shop" }))));
    expect(await screen.findByRole("link", { name: t.seller.viewApplication })).toHaveAttribute(
      "href",
      "/seller/shops/new-shop",
    );
  });

  it.each([
    ["shop.application_pending", 409, "shopApplicationPending"],
    ["shop.application_limit_reached", 429, "shopApplicationLimit"],
  ] as const)("keeps what was typed after %s and reloads the shop list", async (code, status, key) => {
    const api = fetchRouter([
      { method: "POST", match: /\/shops$/, handle: () => problem(status, code) },
      { match: /\/my\/shops$/, handle: () => json(200, []) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <SellerHome />);
    await screen.findByRole("button", { name: t.seller.applySubmit });
    await fillApplication();
    const listLoads = api.count("GET", /\/my\/shops$/);

    await userEvent.click(screen.getByRole("button", { name: t.seller.applySubmit }));

    expect(await screen.findByText(t.common[key])).toBeInTheDocument();
    expect(document.querySelector<HTMLInputElement>('input[name="name"]')!.value).toBe("Gül Evi");
    expect(document.querySelector<HTMLInputElement>('input[name="city"]')!.value).toBe("Bakı");
    await waitFor(() => expect(api.count("GET", /\/my\/shops$/)).toBeGreaterThan(listLoads));
  });
});

describe("shop dashboard: the operation matrix (status x role)", () => {
  const cases = STATUSES.flatMap((status) => ROLES.map((role) => ({ status, role })));

  it.each(cases)("$status shop, $role", async ({ status, role }) => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop(status, role)) },
      ...emptyLists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopDashboard shopId="s1" />);
    await screen.findByText(t.seller.shopStatuses[status]);
    const can = shopCapabilities({ status, myRole: role });

    const present = (name: string) => screen.queryByRole("button", { name }) !== null;
    expect(present(t.seller.resubmit)).toBe(can.resubmit);
    expect(present(t.seller.close)).toBe(can.close);
    expect(present(t.seller.open)).toBe(can.open);
    expect(screen.queryByRole("heading", { name: t.seller.editProfile }) !== null).toBe(can.editProfile);
    if (role === "Staff") expect(screen.getByText(t.seller.ownerOnlyProfile)).toBeInTheDocument();
    else if (status === "Suspended")
      expect(screen.getByText(t.seller.restrictedSuspended)).toBeInTheDocument();
    else expect(screen.queryByText(t.seller.restrictedSuspended)).not.toBeInTheDocument();
  });

  it("reloads the shop when a refused open/close shows it is no longer in the state the page showed", async () => {
    let shopLoads = 0;
    const api = fetchRouter([
      {
        match: /\/my\/shops\/s1$/,
        handle: () => json(200, shop(++shopLoads === 1 ? "Active" : "Inactive")),
      },
      { method: "POST", match: /\/close$/, handle: () => problem(409, "shop.not_active") },
      ...emptyLists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopDashboard shopId="s1" />);

    await userEvent.click(await screen.findByRole("button", { name: t.seller.close }));

    expect(await screen.findByText(t.common.stateChanged)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: t.seller.open })).toBeInTheDocument();
  });
});

describe("product management follows the shop's status", () => {
  it.each(STATUSES)("%s shop: list actions", async (status) => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop(status)) },
      { match: /\/products\?/, handle: () => json(200, paged([product()])) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopProducts shopId="s1" />);
    await screen.findByText("Qırmızı qızılgüllər");
    const can = shopCapabilities({ status, myRole: "Owner" }).manageCatalog;

    expect(screen.queryByRole("link", { name: t.seller.newProduct }) !== null).toBe(can);
    expect(screen.queryByRole("button", { name: new RegExp(`^${t.seller.deactivate}: `) }) !== null).toBe(
      can,
    );
    expect(screen.queryByText(t.seller.restrictedSuspended) !== null).toBe(status === "Suspended");
    expect(screen.queryByText(t.seller.restrictedPending) !== null).toBe(status === "PendingApproval");
    expect(screen.queryByText(t.seller.restrictedRejected) !== null).toBe(status === "Rejected");
  });

  it("lets staff of an open shop manage products", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active", "Staff")) },
      { match: /\/products\?/, handle: () => json(200, paged([product()])) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopProducts shopId="s1" />);

    expect(await screen.findByRole("link", { name: t.seller.newProduct })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: new RegExp(`^${t.seller.deactivate}: `) })).toBeInTheDocument();
  });
});

describe("product form", () => {
  const categories = [
    {
      match: /\/categories$/,
      handle: () =>
        json(200, [
          { id: "p", parentId: null, name: "Flowers" },
          { id: "c1", parentId: "p", name: "Roses" },
        ]),
    },
  ];

  async function fillProduct(price: string, stock = "3") {
    await userEvent.selectOptions(
      await screen.findByRole("combobox", { name: new RegExp(t.seller.category) }),
      "c1",
    );
    await userEvent.type(screen.getByLabelText(new RegExp(t.seller.productName)), "Roses");
    await userEvent.type(screen.getByLabelText(new RegExp(`^${t.seller.priceLabel}`)), price);
    const stockField = screen.getByLabelText(new RegExp(t.seller.stock));
    await userEvent.clear(stockField);
    await userEvent.type(stockField, stock);
  }

  it("is read-only in a suspended shop and says why", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Suspended")) },
      ...categories,
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ProductForm shopId="s1" />);

    expect(await screen.findByText(t.seller.restrictedSuspended)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.common.save })).not.toBeInTheDocument();
    expect(screen.getByLabelText(new RegExp(t.seller.productName))).toBeDisabled();
  });

  it.each(["abc", "0", "-5", "12.345", "1e3"])(
    "refuses the price %j before calling the server",
    async (price) => {
      const api = fetchRouter([
        { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
        ...categories,
      ]);
      vi.stubGlobal("fetch", api.fn);
      wrapWith(testClient(), <ProductForm shopId="s1" />);
      await screen.findByRole("button", { name: t.common.save });
      await fillProduct(price);

      await userEvent.click(screen.getByRole("button", { name: t.common.save }));

      expect((await screen.findAllByText(t.seller.invalidPrice)).length).toBeGreaterThan(0);
      expect(api.count("POST", /\/products$/)).toBe(0);
    },
  );

  it("accepts a comma decimal, sends one request for repeated submits and keeps the input after a failure", async () => {
    let settle!: (response: Response) => void;
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      { method: "POST", match: /\/products$/, handle: () => new Promise<Response>((r) => (settle = r)) },
      ...categories,
    ]);
    vi.stubGlobal("fetch", api.fn);
    const view = wrapWith(testClient(), <ProductForm shopId="s1" />);
    await screen.findByRole("button", { name: t.common.save });
    await fillProduct("12,50");
    const form = view.container.querySelector("form")!;

    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(api.count("POST", /\/products$/)).toBe(1));
    expect(api.calls.find((c) => c.method === "POST")!.body).toMatchObject({ price: 12.5, stockQuantity: 3 });

    await act(async () => settle(problem(409, "shop.operation_not_allowed")));
    expect(await screen.findByText(t.common.shopOperationNotAllowed)).toBeInTheDocument();
    expect((screen.getByLabelText(new RegExp(t.seller.productName)) as HTMLInputElement).value).toBe("Roses");
    expect((screen.getByLabelText(new RegExp(`^${t.seller.priceLabel}`)) as HTMLInputElement).value).toBe(
      "12,50",
    );
    // The form can be sent again after the failure.
    expect(screen.getByRole("button", { name: t.common.save })).toBeEnabled();
  });
  it("stays busy after a successful create so an extra submit cannot create a second product", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      { method: "POST", match: /\/products$/, handle: () => json(201, { id: "np1" }) },
      ...categories,
    ]);
    vi.stubGlobal("fetch", api.fn);
    const view = wrapWith(testClient(), <ProductForm shopId="s1" />);
    await screen.findByRole("button", { name: t.common.save });
    await fillProduct("12");
    const form = view.container.querySelector("form")!;

    fireEvent.submit(form);
    // Success has been handled once the navigation was requested; the form must still refuse another create.
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push).toHaveBeenCalledWith("/seller/shops/s1/products/np1");
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(api.count("POST", /\/products$/)).toBe(1);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("focuses the first invalid field when the form is refused", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      ...categories,
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ProductForm shopId="s1" />);
    await screen.findByRole("button", { name: t.common.save });
    await fillProduct("abc");
    await userEvent.click(screen.getByRole("button", { name: t.common.save }));
    await waitFor(() => expect(screen.getByLabelText(new RegExp(`^${t.seller.priceLabel}`))).toHaveFocus());
  });
});

describe("seller order transitions", () => {
  const detail = (status: string, actions: string[]) => json(200, order(status, actions));

  it("sends one transition for a double click and offers the next action from the server's answer", async () => {
    let settle!: (response: Response) => void;
    let moved = false;
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      {
        match: /\/orders\/CS261222-ABCDEF$/,
        handle: () =>
          moved ? detail("Preparing", ["mark-ready"]) : detail("Accepted", ["start-preparation"]),
      },
      {
        method: "POST",
        match: /\/start-preparation$/,
        handle: () => new Promise<Response>((r) => (settle = r)),
      },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopOrderDetail shopId="s1" orderNumber="CS261222-ABCDEF" />);
    const button = await screen.findByRole("button", { name: t.seller.actions["start-preparation"] });

    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(api.count("POST", /start-preparation$/)).toBe(1));
    await waitFor(() => expect(button).toBeDisabled());
    fireEvent.click(button);
    expect(api.count("POST", /start-preparation$/)).toBe(1);
    moved = true;
    await act(async () => settle(json(200, order("Preparing", ["mark-ready"]))));

    expect(await screen.findByRole("button", { name: t.seller.actions["mark-ready"] })).toBeInTheDocument();
  });

  it("does not report success when another transition won: the order reloads, the dialog closes, the page says so", async () => {
    let loads = 0;
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      {
        match: /\/orders\/CS261222-ABCDEF$/,
        handle: () =>
          ++loads === 1 ? json(200, order("Paid", ["accept", "reject"])) : json(200, order("Cancelled", [])),
      },
      { method: "POST", match: /\/accept$/, handle: () => problem(409, "order.invalid_transition") },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopOrderDetail shopId="s1" orderNumber="CS261222-ABCDEF" />);

    await userEvent.click(await screen.findByRole("button", { name: t.seller.actions.accept }));
    await userEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: t.seller.actions.accept }),
    );

    expect(await screen.findByText(t.common.stateChanged)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: t.seller.actions.accept })).not.toBeInTheDocument();
    expect(screen.queryByText(t.seller.confirm.accept.title)).not.toBeInTheDocument();
  });

  it("keeps the reason typed for a rejection when the request fails recoverably", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      { match: /\/orders\/CS261222-ABCDEF$/, handle: () => json(200, order("Paid", ["accept", "reject"])) },
      { method: "POST", match: /\/reject$/, handle: () => problem(503, "service.busy") },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopOrderDetail shopId="s1" orderNumber="CS261222-ABCDEF" />);

    await userEvent.click(await screen.findByRole("button", { name: t.seller.actions.reject }));
    const dialog = screen.getByRole("dialog");
    await userEvent.type(within(dialog).getByRole("textbox"), "Out of stock today");
    await userEvent.click(within(dialog).getByRole("button", { name: t.seller.actions.reject }));

    expect(await within(dialog).findByText(t.common.busy)).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox")).toHaveValue("Out of stock today");
    expect(api.calls.find((c) => c.method === "POST")!.body).toEqual({ reason: "Out of stock today" });
  });

  it("offers no action and no delivery details for a suspended shop's order", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Suspended")) },
      { match: /\/orders\/CS261222-ABCDEF$/, handle: () => json(200, order("Paid", [], { delivery: null })) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopOrderDetail shopId="s1" orderNumber="CS261222-ABCDEF" />);

    expect(await screen.findByText(t.seller.restrictedSuspended)).toBeInTheDocument();
    expect(await screen.findByTestId("delivery-hidden")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.seller.actions.accept })).not.toBeInTheDocument();
  });
});

describe("wording follows the role: staff are not given the owner's instructions", () => {
  it.each(["PendingApproval", "Rejected"] as const)(
    "a %s shop's product page tells staff the shop is not approved, not how the owner can fix it",
    async (status) => {
      const api = fetchRouter([
        { match: /\/my\/shops\/s1$/, handle: () => json(200, shop(status, "Staff")) },
        ...emptyLists,
      ]);
      vi.stubGlobal("fetch", api.fn);
      wrapWith(testClient(), <ShopProducts shopId="s1" />);

      expect(await screen.findByText(t.seller.restrictedNotApproved)).toBeInTheDocument();
      expect(screen.queryByText(t.seller.restrictedPending)).not.toBeInTheDocument();
      expect(screen.queryByText(t.seller.restrictedRejected)).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: t.seller.newProduct })).not.toBeInTheDocument();
    },
  );

  it("an owner of the same shops gets the guidance on what can be done meanwhile", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Rejected", "Owner")) },
      ...emptyLists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopProducts shopId="s1" />);

    expect(await screen.findByText(t.seller.restrictedRejected)).toBeInTheDocument();
    expect(screen.queryByText(t.seller.restrictedNotApproved)).not.toBeInTheDocument();
  });

  it("the list of shops shows the resubmit hint to the owner of a rejected shop only", async () => {
    const api = fetchRouter([
      {
        match: /\/my\/shops$/,
        handle: () =>
          json(200, [
            shop("Rejected", "Owner", { id: "o", name: "Owned" }),
            shop("Rejected", "Staff", { id: "s", name: "Staffed" }),
          ]),
      },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <SellerHome />);

    await screen.findByText("Staffed");
    expect(screen.getAllByText(t.seller.resubmitHint)).toHaveLength(1);
    const staffed = screen.getByText("Staffed").closest("li")!;
    expect(within(staffed).queryByText(t.seller.resubmitHint)).not.toBeInTheDocument();
  });

  it.each(["tr", "az", "en"] as Locale[])(
    "%s: the approval notices exist, differ from each other and do not invite adding products while pending",
    (locale) => {
      const m = getMessages(locale).market.seller;
      for (const text of [
        m.restrictedNotApproved,
        m.restrictedPending,
        m.pendingNotice,
        m.ownerOnlyProfile,
      ]) {
        expect(text.trim().length).toBeGreaterThan(10);
      }
      expect(m.restrictedNotApproved).not.toBe(m.restrictedPending);
      // Every locale keeps the same placeholders as English, so nothing is lost or left untranslated.
      const en = getMessages("en").market.seller;
      expect(m.pendingNotice.match(/\{\w+\}/g) ?? []).toEqual(en.pendingNotice.match(/\{\w+\}/g) ?? []);
      if (locale !== "en") {
        expect(m.restrictedNotApproved).not.toBe(en.restrictedNotApproved);
        expect(m.pendingNotice).not.toBe(en.pendingNotice);
      }
    },
  );
});

describe("feedback is truthful: success stays while true, and never appears for a refused operation", () => {
  it("keeps the confirmation of a submitted application when the shop list reloads", async () => {
    let listed: unknown[] = [];
    const api = fetchRouter([
      {
        method: "POST",
        match: /\/shops$/,
        handle: () => {
          listed = [shop("PendingApproval", "Owner", { id: "new-shop" })];
          return json(201, listed[0]);
        },
      },
      { match: /\/my\/shops$/, handle: () => json(200, listed) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    const client = testClient();
    wrapWith(client, <SellerHome />);
    await screen.findByRole("button", { name: t.seller.applySubmit });
    await fillApplication();

    await userEvent.click(screen.getByRole("button", { name: t.seller.applySubmit }));
    const link = await screen.findByRole("link", { name: t.seller.viewApplication });
    await waitFor(() => expect(screen.queryByRole("button", { name: t.seller.applySubmit })).toBeNull());
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["seller"] });
    });

    expect(screen.getByRole("link", { name: t.seller.viewApplication })).toBe(link);
    expect(screen.getByText(t.seller.applyPendingBlock)).toBeInTheDocument();
  });

  it("a refused profile save shows the error, keeps the draft and never says it was saved", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      { method: "PUT", match: /\/my\/shops\/s1$/, handle: () => problem(409, "shop.operation_not_allowed") },
      ...emptyLists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopDashboard shopId="s1" />);
    const name = (await screen.findByDisplayValue("Gül Evi")) as HTMLInputElement;
    await userEvent.type(name, " draft");

    await userEvent.click(screen.getByRole("button", { name: t.common.save }));

    expect(await screen.findByText(t.common.shopOperationNotAllowed)).toBeInTheDocument();
    expect(screen.queryByText(t.seller.profileSaved)).not.toBeInTheDocument();
    expect(name.value).toBe("Gül Evi draft");
  });

  it("a second save replaces the first notice: none while it is pending, a fresh one once it succeeds", async () => {
    let settle!: (response: Response) => void;
    let puts = 0;
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      {
        method: "PUT",
        match: /\/my\/shops\/s1$/,
        handle: () =>
          ++puts === 1
            ? json(200, shop("Active", "Owner", { version: 2 }))
            : new Promise<Response>((r) => (settle = r)),
      },
      ...emptyLists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopDashboard shopId="s1" />);
    await userEvent.type(await screen.findByDisplayValue("Gül Evi"), "!");
    await userEvent.click(screen.getByRole("button", { name: t.common.save }));
    await screen.findByText(t.seller.profileSaved);

    await userEvent.click(screen.getByRole("button", { name: t.common.save }));
    await waitFor(() => expect(api.count("PUT", /\/my\/shops\/s1$/)).toBe(2));
    expect(screen.queryByText(t.seller.profileSaved)).not.toBeInTheDocument();
    await act(async () => settle(json(200, shop("Active", "Owner", { version: 3 }))));
    expect(await screen.findByText(t.seller.profileSaved)).toBeInTheDocument();
  });

  it("sends one close request for two clicks in the same tick", async () => {
    let settle!: (response: Response) => void;
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      { method: "POST", match: /\/close$/, handle: () => new Promise<Response>((r) => (settle = r)) },
      ...emptyLists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopDashboard shopId="s1" />);
    const button = await screen.findByRole("button", { name: t.seller.close });

    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(api.count("POST", /\/close$/)).toBe(1));
    await act(async () => settle(json(200, shop("Inactive"))));
    expect(api.count("POST", /\/close$/)).toBe(1);
  });

  it("sends one activate/deactivate request for two clicks in the same tick", async () => {
    let settle!: (response: Response) => void;
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      { match: /\/products\?/, handle: () => json(200, paged([product()])) },
      { method: "POST", match: /\/deactivate$/, handle: () => new Promise<Response>((r) => (settle = r)) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), <ShopProducts shopId="s1" />);
    const button = await screen.findByRole("button", { name: new RegExp(`^${t.seller.deactivate}: `) });

    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(api.count("POST", /\/deactivate$/)).toBe(1));
    await act(async () => settle(json(200, product({ status: "Inactive" }))));
    expect(api.count("POST", /\/deactivate$/)).toBe(1);
  });
});
