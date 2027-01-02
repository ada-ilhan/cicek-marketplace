import type { OrderDetail } from "@cicek/api-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages } from "@/lib/i18n/messages";
import { CustomerOrderDetail } from "./CustomerOrders";

const messages = getMessages("en");
const t = messages.market;

const order = (overrides: Partial<OrderDetail> = {}): OrderDetail =>
  ({
    orderNumber: "CS261222-ABCDEF",
    shopId: "s1",
    shopName: "Rose House",
    status: "PendingPayment",
    currency: "AZN",
    subtotal: 100,
    deliveryFee: 10,
    discount: 0,
    total: 110,
    refundDue: 0,
    paidAt: null,
    createdAt: "2026-12-22T10:00:00Z",
    delivery: null,
    items: [],
    history: [],
    availableActions: ["cancel"],
    ...overrides,
  }) as OrderDetail;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function renderDetail() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <I18nProvider locale="en" messages={messages}>
      <QueryClientProvider client={client}>
        <CustomerOrderDetail orderNumber="CS261222-ABCDEF" />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("CustomerOrderDetail cancellation", () => {
  it("asks for confirmation and a reason before cancelling, and sends nothing until confirmed", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, order()));
    vi.stubGlobal("fetch", fetchMock);
    renderDetail();

    await userEvent.click(await screen.findByRole("button", { name: t.orders.cancel }));
    const dialog = await screen.findByRole("dialog", { name: t.orders.cancelDialogTitle });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await userEvent.click(within(dialog).getByRole("button", { name: t.orders.keepOrder }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cancels with the entered reason and shows the updated status", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, order()))
      .mockResolvedValueOnce(json(200, order({ status: "Cancelled", availableActions: [] })))
      .mockResolvedValue(json(200, order({ status: "Cancelled", availableActions: [] })));
    vi.stubGlobal("fetch", fetchMock);
    renderDetail();

    await userEvent.click(await screen.findByRole("button", { name: t.orders.cancel }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(t.orders.cancelReason), "Changed my mind");
    await userEvent.click(within(dialog).getByRole("button", { name: t.orders.cancelConfirm }));

    expect((await screen.findAllByText(t.orders.statuses.Cancelled)).length).toBeGreaterThan(0);
    const cancelCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/cancel"))!;
    expect((cancelCall[1] as RequestInit).method).toBe("POST");
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(1);
    expect(JSON.parse(String((cancelCall[1] as RequestInit).body))).toEqual({ reason: "Changed my mind" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("confirms the cancellation in a status message that receives focus once the cancel button is gone", async () => {
    const cancelled = order({ status: "Cancelled", availableActions: [] });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(json(200, order()))
        .mockImplementation(async () => json(200, cancelled)),
    );
    renderDetail();

    await userEvent.click(await screen.findByRole("button", { name: t.orders.cancel }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(t.orders.cancelReason), "Changed my mind");
    await userEvent.click(within(dialog).getByRole("button", { name: t.orders.cancelConfirm }));

    const notice = await screen.findByText(t.orders.cancelledNotice);
    expect(notice.closest("[role=status]")).not.toBeNull();
    await waitFor(() => expect(notice.closest('[tabindex="-1"]')).toBe(document.activeElement));
  });

  it("offers no cancellation when the server does not allow it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json(200, order({ status: "Delivered", availableActions: [] }))),
    );
    renderDetail();
    await screen.findByText("CS261222-ABCDEF");
    expect(screen.queryByRole("button", { name: t.orders.cancel })).not.toBeInTheDocument();
  });

  it("reloads the order and withdraws the cancel action when the server refuses because the order moved on", async () => {
    let attempted = false;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).endsWith("/cancel") && init?.method === "POST") {
        attempted = true;
        return Promise.resolve(json(409, { status: 409, code: "order.invalid_transition", title: "x" }));
      }
      return Promise.resolve(
        attempted ? json(200, order({ status: "Accepted", availableActions: [] })) : json(200, order()),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    renderDetail();

    await userEvent.click(await screen.findByRole("button", { name: t.orders.cancel }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(t.orders.cancelReason), "Changed my mind");
    await userEvent.click(within(dialog).getByRole("button", { name: t.orders.cancelConfirm }));

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: t.orders.cancel })).not.toBeInTheDocument(),
    );
  });
});
