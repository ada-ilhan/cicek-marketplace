import { getMessages, locales } from "@/lib/i18n/messages";

// A dismiss button and the destructive confirm button of one dialog must never carry the same text in any language.
describe.each(locales)("confirmation dialog labels in %s", (locale) => {
  const messages = getMessages(locale);

  it("customer order cancellation: keeping the order differs from cancelling it", () => {
    expect(messages.market.orders.keepOrder).not.toBe(messages.market.orders.cancelConfirm);
    expect(messages.market.orders.keepOrder).not.toBe(messages.market.orders.cancel);
  });

  it("administrator confirmation: dismissing differs from confirming and from the cancel-order action", () => {
    expect(messages.admin.confirm.cancel).not.toBe(messages.admin.confirm.confirm);
    expect(messages.admin.confirm.cancel).not.toBe(messages.admin.orders.cancelOrder);
  });
});
