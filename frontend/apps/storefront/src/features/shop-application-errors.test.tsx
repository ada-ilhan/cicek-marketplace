import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages, type Locale } from "@/lib/i18n/messages";
import { AdminShopDetail } from "./admin/AdminShops";
import { SellerHome } from "./seller/SellerHome";
import { ShopDashboard } from "./seller/ShopDashboard";

vi.mock("next/navigation", () => ({
  usePathname: () => "/seller",
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/problem+json", ...headers },
  });

function wrap(children: ReactNode, locale: Locale) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <I18nProvider locale={locale} messages={getMessages(locale)}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </I18nProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

const refusals = [
  { code: "shop.application_pending", status: 409, key: "shopApplicationPending" },
  { code: "shop.application_limit_reached", status: 429, key: "shopApplicationLimit" },
  { code: "rate_limited", status: 429, key: "rateLimited" },
  { code: "service.busy", status: 503, key: "busy" },
] as const;

const shop = (status: string) => ({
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
  status,
  statusReason: "Incomplete",
  commissionRateBps: null,
  createdAt: "2026-10-19T10:00:00Z",
  approvedAt: null,
  myRole: "Owner",
  version: 0,
});

async function fill(name: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  await userEvent.type(input, value);
}

describe("seller application form shows the localized refusal", () => {
  it.each(refusals)("$code ($status) in Azerbaijani, the default locale", async ({ code, status, key }) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation((_url: string, init?: RequestInit) =>
          Promise.resolve(
            init?.method === "POST" ? json(status, { status, code }, { "Retry-After": "60" }) : json(200, []),
          ),
        ),
    );
    wrap(<SellerHome />, "az");
    await screen.findByRole("button", { name: getMessages("az").market.seller.applySubmit });
    await fill("name", "Gül Evi");
    await fill("contactEmail", "g@example.com");
    await fill("contactPhone", "+994 12 000 00 00");
    await fill("addressLine", "Küçə 1");
    await fill("district", "Nəsimi");
    await fill("city", "Bakı");

    await userEvent.click(screen.getByRole("button", { name: getMessages("az").market.seller.applySubmit }));

    const expected = getMessages("az").market.common[key];
    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(expected);
    expect(screen.getByRole("alert").textContent).not.toMatch(/\b60\b/); // Retry-After is forwarded but never shown
  });
});

describe("shop dashboard shows the localized refusal of a resubmission", () => {
  it.each(refusals)("$code ($status) in English and Turkish", async ({ code, status, key }) => {
    for (const locale of ["en", "tr"] as const) {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockImplementation((_url: string, init?: RequestInit) =>
            Promise.resolve(
              init?.method === "POST" ? json(status, { status, code }) : json(200, shop("Rejected")),
            ),
          ),
      );
      const view = wrap(<ShopDashboard shopId="s1" />, locale);
      const messages = getMessages(locale).market;

      await userEvent.click(await screen.findByRole("button", { name: messages.seller.resubmit }));

      expect(await screen.findByText(messages.common[key])).toBeInTheDocument();
      view.unmount();
    }
  });
});

describe("administrator reinstatement conflict", () => {
  it.each(["az", "tr", "en"] as const)("is explained in %s and the dialog stays open", async (locale) => {
    const messages = getMessages(locale);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation((_url: string, init?: RequestInit) =>
          Promise.resolve(
            init?.method === "POST"
              ? json(409, { status: 409, code: "shop.reinstate_pending_conflict" })
              : json(200, { ownerEmail: "o@example.com", activeProducts: 0, shop: shop("Suspended") }),
          ),
        ),
    );
    wrap(<AdminShopDetail shopId="s1" />, locale);

    await userEvent.click(
      await screen.findByRole("button", { name: messages.admin.shops.actions.reinstate }),
    );
    await userEvent.click(screen.getByRole("button", { name: messages.admin.confirm.confirm }));

    expect(await screen.findByText(messages.market.common.shopReinstateConflict)).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
