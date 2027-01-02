import type { Cart } from "@cicek/api-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages } from "@/lib/i18n/messages";
import { CartView } from "./CartView";
import { CheckoutForm } from "./CheckoutForm";

const messages = getMessages("en");
const t = messages.market;

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <I18nProvider locale="en" messages={messages}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </I18nProvider>,
  );
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => vi.unstubAllGlobals());

describe("CartView", () => {
  const cart: Cart = {
    currency: "TRY",
    total: 230,
    itemCount: 3,
    canCheckout: false,
    shops: [
      {
        shopId: "s1",
        shopName: "Gül Bahçesi",
        subtotal: 200,
        deliveryFee: 30,
        total: 230,
        lines: [
          {
            productId: "p1",
            productName: "Roses",
            imageUrl: null,
            unitPrice: 100,
            quantity: 2,
            lineTotal: 200,
            availableQuantity: 5,
            issue: "None",
          },
        ],
      },
      {
        shopId: "s2",
        shopName: "Orkide Evi",
        subtotal: 0,
        deliveryFee: 0,
        total: 0,
        lines: [
          {
            productId: "p2",
            productName: "Orchid",
            imageUrl: null,
            unitPrice: 600,
            quantity: 1,
            lineTotal: 600,
            availableQuantity: 0,
            issue: "ProductUnavailable",
          },
        ],
      },
    ],
  };

  it("shows server totals per shop, flags unavailable items and blocks checkout", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(200, cart)));
    wrap(<CartView />);

    expect(await screen.findByText("Gül Bahçesi")).toBeInTheDocument();
    expect(screen.getByText(t.cart.issues.ProductUnavailable)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(t.cart.issuesAlert);
    expect(screen.getByText(t.cart.splitNotice)).toBeInTheDocument();
    const checkout = screen.getByRole("button", { name: t.cart.checkout });
    expect(checkout).toBeDisabled();
    // The disabled control carries its reason programmatically, not only in the alert above.
    expect(checkout).toHaveAccessibleDescription(t.cart.issuesAlert);
    expect(screen.getAllByText(/230\.00/).length).toBeGreaterThan(0);
  });

  it("gives each line a product-specific quantity and remove name and announces the re-priced total", async () => {
    const afterChange = { ...cart, total: 330, canCheckout: true };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, cart))
      .mockResolvedValue(json(200, afterChange));
    vi.stubGlobal("fetch", fetchMock);
    wrap(<CartView />);

    await screen.findByText("Gül Bahçesi");
    const quantity = screen.getByRole("combobox", { name: `${t.cart.quantity}: Roses` });
    expect(screen.getByRole("button", { name: `${t.cart.remove} Roses` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `${t.cart.remove} Orchid` })).toBeInTheDocument();

    expect(screen.queryByText(/Cart updated/)).not.toBeInTheDocument();
    await userEvent.selectOptions(quantity, "3");
    const status = await screen.findByText(/Cart updated/);
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent(/330\.00/);
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/bff/v1/cart/items/p1");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({ quantity: 3 });
  });

  it("offers at most the server-reported quantity (never a list as long as the stock) and keeps the server quantity when a change is refused", async () => {
    // The API reports availableQuantity = min(stock, 20): a product with a thousand units in stock arrives as 20.
    const big: Cart = {
      ...cart,
      canCheckout: true,
      shops: [
        {
          ...cart.shops[0]!,
          lines: [{ ...cart.shops[0]!.lines[0]!, quantity: 2, availableQuantity: 20 }],
        },
      ],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, big))
      .mockResolvedValue(json(409, { status: 409, code: "cart.insufficient_stock", title: "x" }));
    vi.stubGlobal("fetch", fetchMock);
    wrap(<CartView />);

    const quantity = await screen.findByRole("combobox", { name: `${t.cart.quantity}: Roses` });
    expect(within(quantity).getAllByRole("option")).toHaveLength(20);

    await userEvent.selectOptions(quantity, "20");
    expect(await screen.findByText(t.checkout.errors.insufficientStock)).toBeInTheDocument();
    // The refused change is not shown as done: the control shows what the server holds.
    expect(screen.getByRole("combobox", { name: `${t.cart.quantity}: Roses` })).toHaveValue("2");
    expect(screen.queryByText(/Cart updated/)).not.toBeInTheDocument();
  });

  it("moves focus to the cart region after a line is removed, instead of losing it with the removed button", async () => {
    const without = {
      ...cart,
      canCheckout: true,
      shops: [cart.shops[1]!],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, { ...cart, canCheckout: true }))
      .mockImplementation(async () => json(200, without));
    vi.stubGlobal("fetch", fetchMock);
    wrap(<CartView />);

    await userEvent.click(await screen.findByRole("button", { name: `${t.cart.remove} Roses` }));
    await waitFor(() => expect(screen.queryByRole("button", { name: `${t.cart.remove} Roses` })).toBeNull());
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  });

  it("renders the empty state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json(200, { ...cart, shops: [], total: 0, canCheckout: false })),
    );
    wrap(<CartView />);

    expect(await screen.findByText(t.cart.emptyTitle)).toBeInTheDocument();
  });

  it("renders the error state with retry", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(503, { code: "service.unavailable" })));
    wrap(<CartView />);

    expect(await screen.findByText(t.common.loadError)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.common.retry })).toBeInTheDocument();
  });
});

describe("CheckoutForm", () => {
  async function fillValid() {
    await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.recipientName)), "Ayşe Yılmaz");
    await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.recipientPhone)), "+90 555 000 00 00");
    await userEvent.type(screen.getByLabelText(new RegExp(`^${t.checkout.addressLine}`)), "Moda Cad. 5");
    await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.district)), "Kadıköy");
    await userEvent.type(screen.getByLabelText(new RegExp(`^${t.checkout.city}`)), "İstanbul");
    await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.deliveryDate)), "2030-02-14");
  }

  it("validates on the client without calling the server", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    wrap(<CheckoutForm />);

    await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.recipientPhone)), "abc");
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));

    // Each message appears next to its field and once in the error summary, which receives focus.
    expect(screen.getAllByText(t.checkout.errors.invalidPhone)).toHaveLength(2);
    expect(screen.getAllByText(t.checkout.errors.required).length).toBeGreaterThan(1);
    expect(screen.getByText(t.checkout.errorSummary).closest("[role=alert]")).toHaveFocus();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends one request for repeated submit events and keeps the form busy until the request settles", async () => {
    let resolveCheckout!: (response: Response) => void;
    const fetchMock = vi
      .fn()
      .mockImplementation(() => new Promise<Response>((resolve) => (resolveCheckout = resolve)));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = wrap(<CheckoutForm />);
    await fillValid();
    const form = container.querySelector("form")!;

    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(form).toHaveAttribute("aria-busy", "true"));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCheckout(
        json(200, {
          checkoutId: "c1",
          total: 230,
          currency: "TRY",
          replayed: false,
          orders: [{ orderNumber: "CS261013-AB12CD", shopName: "Gül Bahçesi" }],
        }),
      );
    });
    expect(await screen.findByText(t.checkout.successTitle)).toBeInTheDocument();
    // Order creation is not payment: the confirmation says so and links to the orders.
    expect(screen.getByText(t.checkout.successPaymentNote)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: t.checkout.viewOrders })).toHaveAttribute(
      "href",
      "/account/orders",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("after a terminal 401 says so, offers signing in that returns to checkout, and keeps what was typed", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => json(401, { status: 401, title: "Unauthorized" }));
    vi.stubGlobal("fetch", fetchMock);
    wrap(<CheckoutForm />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));

    expect(await screen.findByText(t.common.signInRequired, { exact: false })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: t.checkout.signInAgain })).toHaveAttribute(
      "href",
      "/login?next=%2Fcheckout",
    );
    // Nothing was created, so the entries are neither locked nor discarded, and no order link is offered.
    expect(screen.getByLabelText(new RegExp(`^${t.checkout.addressLine}`))).toHaveValue("Moda Cad. 5");
    expect(screen.getByLabelText(new RegExp(`^${t.checkout.addressLine}`))).not.toHaveAttribute("readonly");
    expect(screen.queryByRole("link", { name: t.checkout.viewOrders })).not.toBeInTheDocument();
  });
  it("says the outcome is uncertain after a network failure instead of claiming the order failed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network down")));
    wrap(<CheckoutForm />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));

    expect(await screen.findByText(t.checkout.uncertain)).toBeInTheDocument();
    expect(screen.queryByText(t.checkout.errors.itemsUnavailable)).not.toBeInTheDocument();
    // The form stays submittable, but the details are locked: the server replays the original order for the same
    // Idempotency-Key, so an edited resend would report success for details that were never used.
    expect(screen.getByRole("button", { name: t.checkout.submit })).toBeEnabled();
    expect(screen.getByLabelText(new RegExp(t.checkout.recipientName))).toHaveAttribute("readonly");
    expect(screen.getByLabelText(new RegExp(t.checkout.addressLine))).toHaveAttribute("readonly");
  });

  it("unlocks the details when the server answers with a validation error, which proves no order exists for the key", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValue(json(400, { status: 400, title: "x", errors: { deliveryDate: ["invalid"] } }));
    vi.stubGlobal("fetch", fetchMock);
    wrap(<CheckoutForm />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));
    await screen.findByText(t.checkout.uncertain);
    expect(screen.getByLabelText(new RegExp(t.checkout.addressLine))).toHaveAttribute("readonly");

    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));
    await waitFor(() =>
      expect(screen.getByLabelText(new RegExp(t.checkout.addressLine))).not.toHaveAttribute("readonly"),
    );
  });

  it("keeps the key only in memory: a reload starts with a new key, and the key is never stored in the browser", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("network down"));
    vi.stubGlobal("fetch", fetchMock);
    const keyOf = (call: number) =>
      (fetchMock.mock.calls[call]![1] as RequestInit & { headers: Record<string, string> }).headers[
        "Idempotency-Key"
      ];

    const first = wrap(<CheckoutForm />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));
    await screen.findByText(t.checkout.uncertain);
    first.unmount();

    // What a page reload does to this component: a new mount. The server (not this key) is what stops a second order:
    // placing an order consumes the cart in the same transaction, so a repeated checkout finds the cart empty.
    wrap(<CheckoutForm />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(keyOf(1)).not.toBe(keyOf(0));
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain(keyOf(0));
  });

  it("points to the cart for stock, price and availability conflicts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json(409, { code: "checkout.insufficient_stock", status: 409, title: "x" })),
    );
    wrap(<CheckoutForm />);
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));

    expect(await screen.findByText(t.checkout.errors.insufficientStock)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: t.checkout.reviewCart })).toHaveAttribute("href", "/cart");
  });

  it("tells a cart that changed meanwhile to be reviewed, never claims an order exists, and marks the cart it links to as stale", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation((url: string) =>
        Promise.resolve(
          url === "/api/bff/v1/checkout"
            ? json(409, { code: "checkout.cart_changed", status: 409, title: "x" })
            : json(200, { currency: "TRY", total: 0, itemCount: 0, canCheckout: false, shops: [] }),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    client.setQueryData(["cart"], { currency: "TRY", total: 1, itemCount: 1, canCheckout: true, shops: [] });
    render(
      <I18nProvider locale="en" messages={messages}>
        <QueryClientProvider client={client}>
          <CheckoutForm />
        </QueryClientProvider>
      </I18nProvider>,
    );
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));

    expect(await screen.findByText(t.checkout.errors.cartChanged)).toBeInTheDocument();
    expect(screen.queryByText(t.checkout.successTitle)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: t.checkout.reviewCart })).toHaveAttribute("href", "/cart");
    // The details are not locked (no order exists for the key), and the cached cart is marked stale, so the cart page the
    // message links to loads it again instead of showing the old answer for the rest of the freshness window.
    expect(screen.getByLabelText(new RegExp(t.checkout.addressLine))).not.toHaveAttribute("readonly");
    await waitFor(() => expect(client.getQueryState(["cart"])?.isInvalidated).toBe(true));
  });
  it("reuses the same idempotency key when the submission is retried", async () => {
    const result = {
      checkoutId: "c1",
      total: 230,
      currency: "TRY",
      replayed: false,
      orders: [{ orderNumber: "CS261013-AB12CD", shopName: "Gül Bahçesi" }],
    };
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValue(json(200, result));
    vi.stubGlobal("fetch", fetchMock);
    wrap(<CheckoutForm />);

    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));

    expect(await screen.findByText(t.checkout.successTitle)).toBeInTheDocument();
    const keys = fetchMock.mock.calls
      .filter(([url]) => url === "/api/bff/v1/checkout")
      .map(
        ([, init]) => (init as RequestInit & { headers: Record<string, string> }).headers["Idempotency-Key"],
      );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).toBe(keys[1]);

    const body = JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body));
    expect(body).not.toHaveProperty("total");
    expect(body.postalCode).toBeNull();
  });
});
