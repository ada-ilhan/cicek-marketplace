import type { OrderDetail } from "@cicek/api-client";
import { render, screen } from "@testing-library/react";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages, locales } from "@/lib/i18n/messages";
import { OrderDetailPanel } from "./OrderComponents";

const delivery = {
  recipientName: "Aygün Məmmədova",
  recipientPhone: "+994 50 123 45 67",
  addressLine: "Nizami küç. 10",
  district: "Nəsimi",
  city: "Bakı",
  postalCode: "AZ1000",
  deliveryDate: "2026-12-24",
  giftMessage: "Ad günün mübarək!",
};

const order: OrderDetail = {
  orderNumber: "CS261222-ABCDEF",
  shopId: "0199d6a0-0000-7000-8000-000000000001",
  shopName: "Gül Bağı",
  status: "Paid",
  currency: "AZN",
  subtotal: 100,
  deliveryFee: 30,
  discount: 0,
  total: 130,
  refundDue: 0,
  delivery,
  items: [
    {
      productId: "0199d6a0-0000-7000-8000-0000000000aa",
      productName: "Qırmızı qızılgüllər",
      unitPrice: 100,
      quantity: 1,
      lineTotal: 100,
    },
  ],
  history: [
    { from: null, to: "Paid", actor: "Administrator", reason: null, occurredAt: "2026-12-22T10:00:00Z" },
  ],
  availableActions: [],
  financials: { commissionRateBps: 1500, commissionBase: 100, commission: 15, shopEarnings: 85 },
  paymentReference: null,
  cancellationReason: null,
  createdAt: "2026-12-22T09:00:00Z",
  paidAt: "2026-12-22T10:00:00Z",
  completedAt: null,
};

const personalData = [
  delivery.recipientName,
  delivery.recipientPhone,
  delivery.addressLine,
  delivery.giftMessage,
];

function renderPanel(locale: (typeof locales)[number], value: OrderDetail) {
  return render(
    <I18nProvider locale={locale} messages={getMessages(locale)}>
      <OrderDetailPanel order={value} />
    </I18nProvider>,
  );
}

describe.each(locales)("OrderDetailPanel delivery details (%s)", (locale) => {
  it("shows the delivery details when the API provides them", () => {
    const { container } = renderPanel(locale, order);

    for (const text of personalData) {
      expect(container).toHaveTextContent(text);
    }
    expect(screen.queryByTestId("delivery-hidden")).not.toBeInTheDocument();
  });

  it("shows a localized notice, and no personal data, when the API withholds the delivery", () => {
    const { container } = renderPanel(locale, { ...order, delivery: null });

    expect(screen.getByTestId("delivery-hidden")).toHaveTextContent(
      getMessages(locale).market.orders.deliveryHidden,
    );
    expect(getMessages(locale).market.orders.deliveryHidden).not.toBe("");
    for (const text of personalData) {
      expect(container).not.toHaveTextContent(text);
    }
    // The financial and historical record is still rendered.
    expect(container).toHaveTextContent(order.orderNumber);
    expect(container).toHaveTextContent(order.shopName);
  });
});

describe("OrderDetailPanel delivery notice wording", () => {
  it("is translated differently in each language", () => {
    const texts = locales.map((l) => getMessages(l).market.orders.deliveryHidden);
    expect(new Set(texts).size).toBe(locales.length);
  });
});
