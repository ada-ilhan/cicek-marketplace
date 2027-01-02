import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { CartView } from "@/features/cart/CartView";
import { CustomerOrderDetail } from "@/features/orders/CustomerOrders";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages } from "@/lib/i18n/messages";
import { createAppQueryClient, endClientSession } from "./query-client";
import { SessionBound } from "./SessionBound";

const messages = getMessages("en");
const t = messages.market;

vi.mock("next/navigation", () => ({ usePathname: () => "/cart", useRouter: () => ({ push: vi.fn() }) }));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => vi.unstubAllGlobals());

function renderBound(children: ReactNode) {
  const client = createAppQueryClient();
  render(
    <I18nProvider locale="en" messages={messages}>
      <QueryClientProvider client={client}>
        <SessionBound>{children}</SessionBound>
      </QueryClientProvider>
    </I18nProvider>,
  );
  return client;
}

describe("customer account transition in one tab", () => {
  it("does not show the next account the cart error of the previous one", async () => {
    const cart = {
      currency: "TRY",
      total: 200,
      itemCount: 2,
      canCheckout: true,
      shops: [
        {
          shopId: "s1",
          shopName: "Shop A",
          subtotal: 200,
          deliveryFee: 0,
          total: 200,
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
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(async (_url: string, init?: RequestInit) =>
          init?.method === "PUT"
            ? json(409, { status: 409, code: "cart.insufficient_stock", title: "x" })
            : json(200, cart),
        ),
    );
    const client = renderBound(<CartView />);
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: /Roses/ }), "3");
    expect(await screen.findByText(t.checkout.errors.insufficientStock)).toBeInTheDocument();

    await act(async () => {
      await endClientSession(client);
    });

    // The next session renders its own cart afresh (not stuck loading), without the previous session's error.
    expect(await screen.findByRole("combobox", { name: /Roses/ })).toHaveValue("2");
    expect(screen.queryByText(t.checkout.errors.insufficientStock)).not.toBeInTheDocument();
  });

  it("closes a cancellation dialog with its typed reason when the session ends", async () => {
    const order = {
      orderNumber: "CS-1",
      status: "Paid",
      availableActions: ["cancel"],
      items: [],
      history: [],
      createdAt: "2027-01-02T10:00:00Z",
      shopName: "Shop A",
      currency: "TRY",
      subtotal: 100,
      deliveryFee: 0,
      total: 100,
      recipientName: "A",
      recipientPhone: "1",
      addressLine: "x",
      district: "d",
      city: "c",
      deliveryDate: "2027-01-05",
      paymentStatus: "Pending",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => json(200, order)),
    );
    const client = renderBound(<CustomerOrderDetail orderNumber="CS-1" />);
    await userEvent.click(await screen.findByRole("button", { name: t.orders.cancel }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(t.orders.cancelReason), "private reason of A");
    expect(within(dialog).getByLabelText(t.orders.cancelReason)).toHaveValue("private reason of A");

    await act(async () => {
      await endClientSession(client);
    });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByDisplayValue("private reason of A")).not.toBeInTheDocument();
  });
});
