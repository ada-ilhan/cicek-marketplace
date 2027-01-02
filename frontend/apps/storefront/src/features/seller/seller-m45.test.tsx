import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getMessages } from "@/lib/i18n/messages";
import { sellerKeys } from "./api";
import { ShopDashboard } from "./ShopDashboard";
import { ShopOrderDetail } from "./ShopOrders";
import { fetchRouter, json, order, paged, shop, testClient, wrapWith } from "./seller-test-support";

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

describe("a save that finishes after the florist was switched", () => {
  it("does not show shop one's saved notice, overwrite shop two's editor or its cached details", async () => {
    let settle!: (response: Response) => void;
    const one = shop("Active", "Owner", { id: "s1", name: "Shop One" });
    const two = shop("Active", "Owner", { id: "s2", name: "Shop Two" });
    const api = fetchRouter([
      { match: /\/my\/shops\/s1$/, handle: () => json(200, one) },
      { match: /\/my\/shops\/s2$/, handle: () => json(200, two) },
      { method: "PUT", match: /\/my\/shops\/s1$/, handle: () => new Promise<Response>((r) => (settle = r)) },
      ...lists,
    ]);
    vi.stubGlobal("fetch", api.fn);
    const client = testClient();
    client.setQueryData(sellerKeys.shop("s2"), two);
    const view = wrapWith(client, <ShopDashboard shopId="s1" />);
    await screen.findByDisplayValue("Shop One");
    await userEvent.type(nameField(), " edited");
    await userEvent.click(screen.getByRole("button", { name: t.common.save }));
    await waitFor(() => expect(api.count("PUT", /\/my\/shops\/s1$/)).toBe(1));

    view.update(<ShopDashboard shopId="s2" />); // the florist moved on while the save is still on its way
    await screen.findByDisplayValue("Shop Two");
    await act(async () => settle(json(200, { ...one, name: "Shop One edited", version: 2 })));

    expect(screen.queryByText(t.seller.profileSaved)).not.toBeInTheDocument();
    expect(nameField().value).toBe("Shop Two");
    expect((client.getQueryData(sellerKeys.shop("s2")) as { name: string }).name).toBe("Shop Two");
    // Going back to shop one shows shop one (loaded again from the server, which owns what was committed), with a fresh
    // editor: no notice carried over from the save that finished elsewhere.
    view.update(<ShopDashboard shopId="s1" />);
    expect(await screen.findByDisplayValue(/Shop One/)).toBeInTheDocument();
    expect(screen.queryByText(t.seller.profileSaved)).not.toBeInTheDocument();
  });
});

describe("staff see wording that fits their role", () => {
  it("tells staff that only the owner can correct and reapply after a rejection", async () => {
    const rejected = shop("Rejected", "Staff", { statusReason: "Missing licence" });
    vi.stubGlobal(
      "fetch",
      fetchRouter([{ match: /\/my\/shops\/s1$/, handle: () => json(200, rejected) }, ...lists]).fn,
    );
    wrapWith(testClient(), <ShopDashboard shopId="s1" />);

    expect(await screen.findByText(/Only the florist owner can correct the details/)).toBeInTheDocument();
    expect(screen.queryByText(/You can correct your details/)).not.toBeInTheDocument();
  });

  it("labels the shop's share as the florist's earnings for staff, and keeps 'Your earnings' for the owner", async () => {
    for (const [role, label] of [
      ["Staff", t.seller.shopEarnings],
      ["Owner", t.seller.earnings],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        fetchRouter([
          { match: /\/my\/shops\/s1$/, handle: () => json(200, shop("Active", role)) },
          { match: /\/orders\/CS261222-ABCDEF$/, handle: () => json(200, order("Paid", [])) },
        ]).fn,
      );
      const view = wrapWith(testClient(), <ShopOrderDetail shopId="s1" orderNumber="CS261222-ABCDEF" />);

      expect(await screen.findByText(label)).toBeInTheDocument();
      view.unmount();
    }
  });
});
