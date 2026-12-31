import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getMessages } from "@/lib/i18n/messages";
import { createAppQueryClient, endClientSession } from "@/lib/query-client";
import { SessionBound } from "@/lib/SessionBound";
import { sellerKeys } from "./api";
import { SellerHome } from "./SellerHome";
import { ShopDashboard } from "./ShopDashboard";
import { ProductForm } from "./ShopProducts";
import { ShopOrderDetail } from "./ShopOrders";
import { fetchRouter, json, order, paged, product, shop, testClient, wrapWith } from "./seller-test-support";

vi.mock("next/navigation", () => ({
  usePathname: () => "/seller",
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => vi.unstubAllGlobals());

const t = getMessages("en").market;
const lists = [
  { match: /\/products\?/, handle: () => json(200, paged([])) },
  { match: /\/orders\?/, handle: () => json(200, paged([])) },
];
const nameField = () => screen.getByLabelText(new RegExp(`^${t.seller.name}`)) as HTMLInputElement;

describe("switching between a seller's shops", () => {
  it("never shows (or keeps) one shop's draft and result in another shop's editor", async () => {
    const api = fetchRouter([
      {
        match: /\/my\/shops\/s1$/,
        handle: () => json(200, shop("Active", "Owner", { id: "s1", name: "Shop One" })),
      },
      {
        match: /\/my\/shops\/s2$/,
        handle: () => json(200, shop("Active", "Owner", { id: "s2", name: "Shop Two" })),
      },
      {
        method: "PUT",
        match: /\/my\/shops\/s1$/,
        handle: () => json(409, { status: 409, code: "conflict.concurrent_update" }),
      },
      ...lists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    // The second shop is already cached (the seller visited it before), so the switch has no loading phase that would
    // unmount the editor by itself: only the keyed gate keeps one shop's draft out of the other.
    const client = testClient();
    client.setQueryData(sellerKeys.shop("s2"), shop("Active", "Owner", { id: "s2", name: "Shop Two" }));
    const view = wrapWith(client, <ShopDashboard shopId="s1" />);
    await screen.findByDisplayValue("Shop One");
    await userEvent.type(nameField(), " private draft");
    expect(nameField().value).toBe("Shop One private draft");
    await userEvent.click(screen.getByRole("button", { name: t.common.save }));
    await screen.findByText(t.common.conflict); // component state of shop one: an error banner

    view.update(<ShopDashboard shopId="s2" />);

    await screen.findByDisplayValue("Shop Two");
    expect(nameField().value).toBe("Shop Two");
    expect(screen.queryByDisplayValue(/private draft/)).not.toBeInTheDocument();
    expect(screen.queryByText(t.common.conflict)).not.toBeInTheDocument();
  });
});

describe("a seller's private state ends with the session", () => {
  function renderBound(children: React.ReactNode) {
    const client = createAppQueryClient();
    const view = wrapWith(client, <SessionBound>{children}</SessionBound>);
    return { client, view };
  }

  it("clears the shop application form for the next account", async () => {
    const api = fetchRouter([{ match: /\/my\/shops$/, handle: () => json(200, []) }]);
    vi.stubGlobal("fetch", api.fn);
    const { client } = renderBound(<SellerHome />);
    await screen.findByRole("button", { name: t.seller.applySubmit });
    await userEvent.type(nameField(), "Customer A florist");
    await userEvent.type(screen.getByLabelText(new RegExp(t.seller.addressLine)), "Private street 5");

    await act(async () => {
      await endClientSession(client);
    });

    await screen.findByRole("button", { name: t.seller.applySubmit });
    expect(nameField().value).toBe("");
    expect((screen.getByLabelText(new RegExp(t.seller.addressLine)) as HTMLInputElement).value).toBe("");
  });

  it("clears the profile draft, the saved notice and the error of the previous account", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      {
        method: "PUT",
        match: /\/my\/shops\/s1$/,
        handle: () => json(409, { status: 409, code: "conflict.concurrent_update" }),
      },
      ...lists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    const { client } = renderBound(<ShopDashboard shopId="s1" />);
    await screen.findByDisplayValue("Gül Evi");
    await userEvent.type(nameField(), " A-draft");
    await userEvent.click(screen.getByRole("button", { name: t.common.save }));
    await screen.findByText(t.common.conflict);

    await act(async () => {
      await endClientSession(client);
    });

    await waitFor(() => expect(screen.queryByText(t.common.conflict)).not.toBeInTheDocument());
    await screen.findByDisplayValue("Gül Evi");
    expect(screen.queryByDisplayValue(/A-draft/)).not.toBeInTheDocument();
  });

  it("closes an open rejection dialog and forgets the reason typed in it", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      { match: /\/orders\/CS261222-ABCDEF$/, handle: () => json(200, order("Paid", ["accept", "reject"])) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    const { client } = renderBound(<ShopOrderDetail shopId="s1" orderNumber="CS261222-ABCDEF" />);
    await userEvent.click(await screen.findByRole("button", { name: t.seller.actions.reject }));
    await userEvent.type(within(screen.getByRole("dialog")).getByRole("textbox"), "customer A phone 555");

    await act(async () => {
      await endClientSession(client);
    });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByDisplayValue(/customer A phone/)).not.toBeInTheDocument();
  });

  it("clears the typed product fields", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      { match: /\/categories$/, handle: () => json(200, []) },
      { match: /\/products\/p1$/, handle: () => json(200, product()) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    const { client } = renderBound(<ProductForm shopId="s1" productId="p1" />);
    const field = await screen.findByLabelText(new RegExp(t.seller.productName));
    await userEvent.type(field, " A-secret-edit");

    await act(async () => {
      await endClientSession(client);
    });

    await waitFor(() => expect(screen.queryByDisplayValue(/A-secret-edit/)).not.toBeInTheDocument());
  });

  it("does not let a save that completes after the session ended repopulate the cache or the form", async () => {
    let settle!: (response: Response) => void;
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      { method: "PUT", match: /\/my\/shops\/s1$/, handle: () => new Promise<Response>((r) => (settle = r)) },
      ...lists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    const { client } = renderBound(<ShopDashboard shopId="s1" />);
    await screen.findByDisplayValue("Gül Evi");
    await userEvent.type(nameField(), " A-edit");
    await userEvent.click(screen.getByRole("button", { name: t.common.save }));
    await waitFor(() => expect(settle).toBeDefined());

    await act(async () => {
      await endClientSession(client);
    });
    await act(async () => {
      settle(json(200, shop("Active", "Owner", { name: "Gül Evi A-edit", version: 2 })));
    });

    await screen.findByDisplayValue("Gül Evi");
    expect(screen.queryByText(t.seller.profileSaved)).not.toBeInTheDocument();
    expect((client.getQueryData(sellerKeys.shop("s1")) as { name: string } | undefined)?.name).toBe(
      "Gül Evi",
    );
  });

  it("keeps an active form while nothing ends the session (a renewed session reloads data only)", async () => {
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active")) },
      ...lists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    const { client } = renderBound(<ShopDashboard shopId="s1" />);
    await screen.findByDisplayValue("Gül Evi");
    await userEvent.type(nameField(), " keep-me");

    await act(async () => {
      await client.invalidateQueries({ queryKey: sellerKeys.shop("s1") });
    });

    expect(nameField().value).toBe("Gül Evi keep-me");
  });
});
