import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PortalBar } from "@/components/PortalBar";
import { SiteNav } from "@/components/SiteNav";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages, locales, type Locale } from "@/lib/i18n/messages";
import type { PortalNavigation } from "@/lib/portal-navigation";
import { consumeUnconfirmedSignOut } from "@/lib/signout-notice";
import { SignOutButton } from "./SignOutButton";

const replace = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, refresh }),
  usePathname: () => "/seller",
}));

const NAVIGATION: Record<"customer" | "seller" | "admin", PortalNavigation> = {
  customer: {
    portal: "customer",
    home: "/",
    customerPages: true,
    registration: true,
    sellerHref: null,
    adminHref: null,
  },
  seller: {
    portal: "seller",
    home: "/seller",
    customerPages: false,
    registration: true,
    sellerHref: "/seller",
    adminHref: null,
  },
  admin: {
    portal: "admin",
    home: "/admin",
    customerPages: false,
    registration: false,
    sellerHref: null,
    adminHref: "/admin",
  },
};

function renderWith(ui: React.ReactNode, locale: Locale = "en") {
  const client = new QueryClient();
  const clear = vi.spyOn(client, "clear");
  render(
    <I18nProvider locale={locale} messages={getMessages(locale)}>
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    </I18nProvider>,
  );
  return { clear };
}

const signOutLabel = (locale: Locale = "en") => getMessages(locale).account.signOut;

beforeEach(() => window.sessionStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  replace.mockReset();
  refresh.mockReset();
});

describe("SignOutButton", () => {
  it("signs out and goes to the configured destination, confirmed", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const { clear } = renderWith(<SignOutButton redirectTo="/login" />);

    await userEvent.click(screen.getByRole("button", { name: signOutLabel() }));

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/auth/logout");
    expect(clear).toHaveBeenCalled();
    expect(consumeUnconfirmedSignOut()).toBe(false);
  });

  it("leaves the unconfirmed-revocation notice when the server could not confirm, and still signs out locally", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: 503, code: "session.logout_unconfirmed" }), {
          status: 503,
          headers: { "Content-Type": "application/problem+json" },
        }),
      ),
    );
    const { clear } = renderWith(<SignOutButton redirectTo="/login" />);

    await userEvent.click(screen.getByRole("button", { name: signOutLabel() }));

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
    expect(clear).toHaveBeenCalled();
    expect(consumeUnconfirmedSignOut()).toBe(true);
  });

  it("reports a sign-out that never reached the BFF as an alert and does not navigate or retry", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    const { clear } = renderWith(<SignOutButton redirectTo="/login" />);

    await userEvent.click(screen.getByRole("button", { name: signOutLabel() }));

    expect(await screen.findByRole("alert")).toHaveTextContent(getMessages("en").account.signOutFailed);
    expect(replace).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: signOutLabel() })).toBeEnabled();
  });

  it.each(locales)("is labelled in %s", (locale) => {
    renderWith(<SignOutButton redirectTo="/" />, locale);
    expect(screen.getByRole("button", { name: signOutLabel(locale) })).toBeInTheDocument();
    expect(signOutLabel(locale).length).toBeGreaterThan(0);
  });
});

describe("sign-out in the navigation", () => {
  it.each(["seller", "admin"] as const)(
    "is offered in the %s portal when signed in, and leads to /login",
    async (portal) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
      renderWith(<PortalBar signedIn navigation={NAVIGATION[portal]} brand={null} />);

      await userEvent.click(screen.getByRole("button", { name: signOutLabel() }));

      await waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
    },
  );

  it("is not offered to a visitor who is not signed in", () => {
    renderWith(<PortalBar signedIn={false} navigation={NAVIGATION.seller} brand={null} />);
    expect(screen.queryByRole("button", { name: signOutLabel() })).not.toBeInTheDocument();
  });

  it("is left to the account page in the customer portal (no second button in the navigation)", () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ permissions: [] })));
    renderWith(<SiteNav signedIn navigation={NAVIGATION.customer} brand={null} />);
    expect(screen.queryByRole("button", { name: signOutLabel() })).not.toBeInTheDocument();
  });
});
