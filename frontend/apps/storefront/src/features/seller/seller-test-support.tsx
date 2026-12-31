import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages, type Locale } from "@/lib/i18n/messages";
import type { ShopStatus } from "./shop-policy";

/** Shared fixtures and a tiny fetch router for the seller component tests (synthetic data only). */
export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": status >= 400 ? "application/problem+json" : "application/json" },
  });

export const problem = (status: number, code: string) => json(status, { status, code, title: code });

export function shop(
  status: ShopStatus,
  myRole: "Owner" | "Staff" = "Owner",
  over: Record<string, unknown> = {},
) {
  return {
    id: "s1",
    name: "Gül Evi",
    slug: "gul-evi",
    description: null,
    contactEmail: "g@example.com",
    contactPhone: "+994 12 000 00 00",
    addressLine: "Küçə 1",
    district: "Nəsimi",
    city: "Bakı",
    postalCode: null,
    imageUrl: null,
    status,
    statusReason: status === "Rejected" || status === "Suspended" ? "Incomplete details" : null,
    commissionRateBps: null,
    createdAt: "2026-10-19T10:00:00Z",
    approvedAt: null,
    myRole,
    version: 1,
    ...over,
  };
}

export const paged = (items: unknown[]) => ({
  items,
  page: 1,
  pageSize: 20,
  totalCount: items.length,
  totalPages: items.length === 0 ? 0 : 1,
});

export function product(over: Record<string, unknown> = {}) {
  return {
    id: "p1",
    shopId: "s1",
    categoryId: "c1",
    name: "Qırmızı qızılgüllər",
    description: null,
    price: 25,
    currency: "AZN",
    stockQuantity: 5,
    status: "Active",
    images: [],
    version: 1,
    ...over,
  };
}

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

export function order(status: string, availableActions: string[], over: Record<string, unknown> = {}) {
  return {
    orderNumber: "CS261222-ABCDEF",
    shopId: "s1",
    shopName: "Gül Evi",
    status,
    currency: "AZN",
    subtotal: 100,
    deliveryFee: 30,
    discount: 0,
    total: 130,
    refundDue: 0,
    delivery,
    items: [
      { productId: "p1", productName: "Qırmızı qızılgüllər", unitPrice: 100, quantity: 1, lineTotal: 100 },
    ],
    history: [
      { from: null, to: "Paid", actor: "Administrator", reason: null, occurredAt: "2026-12-22T10:00:00Z" },
    ],
    availableActions,
    financials: { commissionRateBps: 1500, commissionBase: 100, commission: 15, shopEarnings: 85 },
    paymentReference: null,
    cancellationReason: null,
    createdAt: "2026-12-22T09:00:00Z",
    paidAt: "2026-12-22T10:00:00Z",
    completedAt: null,
    ...over,
  };
}

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;
export interface Route {
  method?: string;
  match: RegExp;
  handle: Handler;
}

/** A fetch stand-in: the first route whose method and URL match answers; anything else is a test error. */
export function fetchRouter(routes: Route[]) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes.find((r) => (r.method ?? "GET") === method && r.match.test(url));
    if (!route) throw new Error(`unexpected request ${method} ${url}`);
    return route.handle(url, init);
  });
  return {
    fn,
    calls,
    count: (method: string, match: RegExp) =>
      calls.filter((c) => c.method === method && match.test(c.url)).length,
  };
}

export function wrapWith(client: QueryClient, children: ReactNode, locale: Locale = "en") {
  const tree = (content: ReactNode) => (
    <I18nProvider locale={locale} messages={getMessages(locale)}>
      <QueryClientProvider client={client}>{content}</QueryClientProvider>
    </I18nProvider>
  );
  const view = render(tree(children));
  /** Renders other children in the same providers, at the same position (what a route change to another id does). */
  return Object.assign(view, { update: (content: ReactNode) => view.rerender(tree(content)) });
}

export const testClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
