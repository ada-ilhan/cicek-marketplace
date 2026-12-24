import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { BrandMark } from "@/components/BrandMark";
import { CollapsibleNav } from "@/components/CollapsibleNav";
import { NavLink } from "@/components/NavLink";
import { PortalBar } from "@/components/PortalBar";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages, locales, type Locale } from "@/lib/i18n/messages";
import { portalNavigation } from "@/lib/portal-navigation";

const route = vi.hoisted(() => ({ path: "/" }));
vi.mock("next/navigation", () => ({
  usePathname: () => route.path,
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const origins = {
  customer: "https://cicek.example",
  seller: "https://seller.cicek.example",
  admin: "https://admin.cicek.example",
} as const;

function renderWith(ui: ReactNode, locale: Locale = "en") {
  return render(
    <I18nProvider locale={locale} messages={getMessages(locale)}>
      <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>
    </I18nProvider>,
  );
}

const signedInUser = { id: "1", email: "owner@example.com", roles: ["Customer"], permissions: [] };

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(() => Promise.resolve(Response.json(signedInUser))),
  );
});

afterEach(() => {
  route.path = "/";
  vi.unstubAllGlobals();
});

describe("NavLink", () => {
  it("marks exactly the current page with aria-current and no other link", () => {
    route.path = "/admin/shops/42";
    renderWith(
      <nav>
        <NavLink href="/admin" exact>
          Overview
        </NavLink>
        <NavLink href="/admin/shops">Shops</NavLink>
        <NavLink href="/admin/orders">Orders</NavLink>
        <NavLink href="/admin/shops-archive">Archive</NavLink>
      </nav>,
    );
    expect(screen.getByRole("link", { name: "Shops" })).toHaveAttribute("aria-current", "page");
    for (const name of ["Overview", "Orders", "Archive"]) {
      expect(screen.getByRole("link", { name })).not.toHaveAttribute("aria-current");
    }
  });
});

describe("CollapsibleNav", () => {
  function Nav() {
    return (
      <CollapsibleNav brand={<span>Brand</span>} label="Sections" toggleLabel="Menu">
        <li>
          <NavLink href="/admin/shops">Shops</NavLink>
        </li>
      </CollapsibleNav>
    );
  }

  it("exposes its state, controls its panel and hides the links while closed", async () => {
    renderWith(<Nav />);
    const toggle = screen.getByRole("button", { name: "Menu" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const panel = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(panel).toHaveClass("hidden");
    expect(panel.tagName).toBe("NAV"); // the landmark is the controlled panel and is hidden while closed

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(panel).toHaveClass("block");
    expect(
      within(screen.getByRole("navigation", { name: "Sections" })).getByRole("link"),
    ).toBeInTheDocument();
  });

  it("closes on Escape and returns focus to the toggle", async () => {
    renderWith(<Nav />);
    const toggle = screen.getByRole("button", { name: "Menu" });
    await userEvent.click(toggle);
    screen.getByRole("link", { name: "Shops" }).focus();
    await userEvent.keyboard("{Escape}");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveFocus();
  });

  it("ignores Escape while focus is outside the navigation (an open dialog elsewhere keeps it)", async () => {
    renderWith(
      <>
        <Nav />
        <button type="button">Elsewhere</button>
      </>,
    );
    const toggle = screen.getByRole("button", { name: "Menu" });
    await userEvent.click(toggle);
    screen.getByRole("button", { name: "Elsewhere" }).focus();
    await userEvent.keyboard("{Escape}");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Elsewhere" })).toHaveFocus();
  });

  it("closes when the page changes", async () => {
    const { rerender } = renderWith(<Nav />);
    const toggle = screen.getByRole("button", { name: "Menu" });
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    route.path = "/admin/orders";
    act(() => {
      rerender(
        <I18nProvider locale="en" messages={getMessages("en")}>
          <QueryClientProvider client={new QueryClient()}>
            <Nav />
          </QueryClientProvider>
        </I18nProvider>,
      );
    });
    expect(screen.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "false");
  });
});

describe("BrandMark", () => {
  it("shows the name as text when no logo exists, with an optional portal label", () => {
    render(<BrandMark name="Çiçək" label="Seller portal" />);
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "/");
    expect(link).toHaveTextContent("Çiçək");
    expect(link).toHaveTextContent("Seller portal");
    expect(link.querySelector("img")).toBeNull();
  });

  it("puts an approved logo beside the visible name as a decorative image (nothing is announced twice)", () => {
    render(<BrandMark name="Çiçək" logo={{ src: "/brand/logo.svg", width: 120, height: 32 }} />);
    const link = screen.getByRole("link");
    const image = link.querySelector("img")!;
    expect(image).toHaveAttribute("alt", "");
    expect(link).toHaveAccessibleName("Çiçək");
  });
});

describe.each(locales)("portal chrome (%s)", (locale) => {
  const messages = getMessages(locale);

  it("gives the customer storefront its full navigation and no portal label", () => {
    renderWith(
      <SiteHeader
        messages={messages}
        signedIn={false}
        navigation={portalNavigation({ portal: "customer", portalOrigins: origins })}
      />,
      locale,
    );
    const nav = screen.getByRole("navigation", { name: messages.nav.mainLabel });
    expect(within(nav).getByRole("link", { name: messages.market.nav.products })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: messages.nav.signIn })).toBeInTheDocument();
    expect(screen.queryByText(messages.nav.portalSeller)).not.toBeInTheDocument();
    expect(screen.queryByText(messages.nav.portalAdmin)).not.toBeInTheDocument();
  });

  it("gives the seller portal its own label and links, and no storefront or administrator links", () => {
    renderWith(
      <SiteHeader
        messages={messages}
        signedIn
        navigation={portalNavigation({ portal: "seller", portalOrigins: origins })}
      />,
      locale,
    );
    expect(screen.getByText(messages.nav.portalSeller)).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: messages.nav.sellerNavLabel });
    expect(within(nav).getByRole("link", { name: messages.market.seller.myShops })).toHaveAttribute(
      "href",
      "/seller",
    );
    for (const link of screen.getAllByRole("link")) {
      expect(link.getAttribute("href")).not.toMatch(/admin|\/products|\/shops$|\/cart|\/account/);
    }
    expect(screen.queryByRole("navigation", { name: messages.nav.mainLabel })).not.toBeInTheDocument();
  });

  it("gives the administrator portal its label, sign-out and language, but no seller or storefront links", () => {
    renderWith(
      <SiteHeader
        messages={messages}
        signedIn
        navigation={portalNavigation({ portal: "admin", portalOrigins: origins })}
      />,
      locale,
    );
    expect(screen.getByText(messages.nav.portalAdmin)).toBeInTheDocument();
    for (const link of screen.getAllByRole("link")) {
      expect(link.getAttribute("href")).not.toMatch(/seller|\/products|\/cart|\/account|^https?:/);
    }
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument(); // the sections live inside the page (AdminShell)
    expect(screen.getByRole("button", { name: messages.account.signOut })).toBeInTheDocument();
  });

  it("offers a signed-out visitor of the seller portal sign-in and registration, but of the administrator portal only sign-in", () => {
    const seller = renderWith(
      <PortalBar
        signedIn={false}
        navigation={portalNavigation({ portal: "seller", portalOrigins: origins })}
        brand={null}
      />,
      locale,
    );
    expect(screen.getByRole("link", { name: messages.nav.signIn })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: messages.nav.register })).toBeInTheDocument();
    seller.unmount();

    renderWith(
      <PortalBar
        signedIn={false}
        navigation={portalNavigation({ portal: "admin", portalOrigins: origins })}
        brand={null}
      />,
      locale,
    );
    expect(screen.getByRole("link", { name: messages.nav.signIn })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: messages.nav.register })).not.toBeInTheDocument();
  });

  it("uses a compact footer without extra landmarks in the seller and administrator portals", () => {
    for (const portal of ["seller", "admin"] as const) {
      const view = render(
        <SiteFooter
          messages={messages}
          signedIn
          navigation={portalNavigation({ portal, portalOrigins: origins })}
        />,
      );
      expect(screen.getByRole("contentinfo")).toHaveTextContent(messages.footer.rights);
      expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it("keeps the full footer on the storefront", () => {
    render(
      <SiteFooter
        messages={messages}
        signedIn={false}
        navigation={portalNavigation({ portal: "customer", portalOrigins: origins })}
      />,
    );
    expect(screen.getAllByRole("navigation").length).toBeGreaterThanOrEqual(2);
  });
});

describe("signed-in account in the seller and administrator bar", () => {
  it.each(["seller", "admin"] as const)("shows which account the %s session belongs to", async (portal) => {
    renderWith(
      <PortalBar signedIn navigation={portalNavigation({ portal, portalOrigins: origins })} brand={null} />,
    );
    expect(await screen.findByText("owner@example.com")).toBeInTheDocument();
  });

  it("makes no current-user request for a visitor who is not signed in", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderWith(
      <PortalBar
        signedIn={false}
        navigation={portalNavigation({ portal: "seller", portalOrigins: origins })}
        brand={null}
      />,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("landmark names", () => {
  it("are distinct between the main navigation and the administrator sections in every locale", () => {
    for (const locale of locales) {
      const { nav } = getMessages(locale);
      expect(new Set([nav.mainLabel, nav.sellerNavLabel, nav.adminNavLabel]).size).toBe(3);
    }
  });
});
