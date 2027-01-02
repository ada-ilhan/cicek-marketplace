import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getMessages } from "@/lib/i18n/messages";
import { AdminCategories } from "./AdminCategories";
import { AdminShopList } from "./AdminShops";
import { parseSortOrder } from "./sort-order";
import { asAdmin, fetchRouter, json, paged, testClient, wrapWith } from "./admin-test-support";

const params = vi.hoisted(() => ({ current: new URLSearchParams() }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/shops",
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => params.current,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  params.current = new URLSearchParams();
});

const t = getMessages("en").admin;

describe("parseSortOrder", () => {
  it.each([
    ["0", 0],
    ["7", 7],
    [" 42 ", 42],
    ["10000", 10000],
  ])("accepts %j", (input, expected) => expect(parseSortOrder(input)).toBe(expected));

  it.each(["", "abc", "-1", "1.5", "1e3", "0x10", "10001", "100000", "+5"])("refuses %j", (input) =>
    expect(parseSortOrder(input)).toBeNull(),
  );
});

describe("category order validation", () => {
  const routes = () =>
    fetchRouter([
      { match: /\/admin\/categories$/, handle: () => json(200, []) },
      {
        method: "POST",
        match: /\/admin\/categories$/,
        handle: () =>
          json(201, { id: "n", name: "Tulips", slug: "t", parentId: null, sortOrder: 5, isActive: true }),
      },
    ]);

  it("refuses a non-numeric or out-of-range order without sending anything and keeps what was typed", async () => {
    const api = routes();
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminCategories />));
    const name = await screen.findByLabelText(new RegExp(`^${t.categories.name}`));
    await userEvent.type(name, "Tulips");
    const order = screen.getByLabelText(t.categories.sortOrder);
    await userEvent.clear(order);
    // A number field holds only numeric text in a browser; the form must still refuse what it cannot accept.
    fireEvent.change(order, { target: { value: "-3" } });

    fireEvent.submit(name.closest("form")!);

    expect(await screen.findByText(t.categories.sortOrderInvalid)).toBeInTheDocument();
    expect(api.count("POST", /categories/)).toBe(0);
    expect(name).toHaveValue("Tulips");
  });

  it("shows a blank name and a bad order together (English shown here; the keys exist in every language by type)", async () => {
    const api = routes();
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminCategories />));
    const name = await screen.findByLabelText(new RegExp(`^${t.categories.name}`));
    await userEvent.type(name, "   ");
    fireEvent.change(screen.getByLabelText(t.categories.sortOrder), { target: { value: "20000" } });

    fireEvent.submit(name.closest("form")!);

    expect(await screen.findByText(t.categories.sortOrderInvalid)).toBeInTheDocument();
    expect(screen.getAllByText(getMessages("en").market.checkout.errors.required).length).toBeGreaterThan(0);
    expect(api.count("POST", /categories/)).toBe(0);
  });
  it("sends a valid whole-number order as typed", async () => {
    const api = routes();
    vi.stubGlobal("fetch", api.fn);
    wrapWith(testClient(), asAdmin(<AdminCategories />));
    const name = await screen.findByLabelText(new RegExp(`^${t.categories.name}`));
    await userEvent.type(name, "Tulips");
    const order = screen.getByLabelText(t.categories.sortOrder);
    await userEvent.clear(order);
    await userEvent.type(order, "5");

    fireEvent.submit(name.closest("form")!);

    await waitFor(() => expect(api.count("POST", /categories/)).toBe(1));
    expect(api.calls.find((c) => c.method === "POST")!.body).toMatchObject({ name: "Tulips", sortOrder: 5 });
  });
});

describe("administrator florist list", () => {
  it("follows the address: navigating to ?status=PendingApproval while the list is open applies that filter", async () => {
    const api = fetchRouter([{ match: /\/admin\/shops\?/, handle: () => json(200, paged([])) }]);
    vi.stubGlobal("fetch", api.fn);
    const view = wrapWith(testClient(), asAdmin(<AdminShopList />));
    const filter = (await screen.findByLabelText(t.shops.statusFilter)) as HTMLSelectElement;
    expect(filter.value).toBe("");

    params.current = new URLSearchParams("status=PendingApproval");
    view.update(asAdmin(<AdminShopList />));

    await waitFor(() =>
      expect((screen.getByLabelText(t.shops.statusFilter) as HTMLSelectElement).value).toBe(
        "PendingApproval",
      ),
    );
    await waitFor(() => expect(api.calls.some((c) => /status=PendingApproval/.test(c.url))).toBe(true));
  });
});
