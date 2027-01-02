import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getMessages } from "@/lib/i18n/messages";
import { createAppQueryClient, endClientSession } from "@/lib/query-client";
import { SessionBound } from "@/lib/SessionBound";
import { AdminCategories } from "./AdminCategories";
import { AdminOrderDetail } from "./AdminOrders";
import { AdminShell } from "./AdminShell";
import { AdminShopDetail } from "./AdminShops";
import { adminPermissions } from "./permissions";
import {
  ADMIN_PERMISSIONS,
  SUPPORT_PERMISSIONS,
  adminShop,
  asAdmin,
  fetchRouter,
  json,
  me,
  order,
  paged,
  problem,
  wrapWith,
} from "./admin-test-support";

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin",
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => vi.unstubAllGlobals());

const messages = getMessages("en");
const t = messages.admin;
const NUMBER = "CS261222-ABCDEF";

function renderBound(children: React.ReactNode) {
  const client = createAppQueryClient();
  const view = wrapWith(client, <SessionBound>{children}</SessionBound>);
  return { client, view };
}

const endSession = (client: ReturnType<typeof createAppQueryClient>) =>
  act(async () => {
    await endClientSession(client);
  });

describe("an administrator's private state ends with the session", () => {
  it("clears a typed rejection reason and closes the decision dialog for the next account", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRouter([{ match: /\/admin\/shops\/s1$/, handle: () => json(200, adminShop("PendingApproval")) }])
        .fn,
    );
    const { client } = renderBound(asAdmin(<AdminShopDetail shopId="s1" />));
    await userEvent.click(await screen.findByRole("button", { name: t.shops.actions.reject }));
    await userEvent.type(screen.getByLabelText(t.confirm.reasonLabel), "Private complaint text");

    await endSession(client);

    await screen.findByRole("button", { name: t.shops.actions.reject });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue(/Private complaint/)).not.toBeInTheDocument();
  });

  it("clears the typed commission rate", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRouter([{ match: /\/admin\/shops\/s1$/, handle: () => json(200, adminShop("Active")) }]).fn,
    );
    const { client } = renderBound(asAdmin(<AdminShopDetail shopId="s1" />));
    const field = await screen.findByLabelText(new RegExp(t.shops.commission.replace(/[()]/g, "\\$&")));
    await userEvent.clear(field);
    await userEvent.type(field, "777");

    await endSession(client);

    const again = await screen.findByLabelText(new RegExp(t.shops.commission.replace(/[()]/g, "\\$&")));
    expect((again as HTMLInputElement).value).not.toBe("777");
  });

  it("clears the payment reference and a cancellation reason", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRouter([
        {
          match: new RegExp(`/admin/orders/${NUMBER}$`),
          handle: () => json(200, order("PendingPayment", ["record-payment", "cancel"])),
        },
      ]).fn,
    );
    const { client } = renderBound(asAdmin(<AdminOrderDetail orderNumber={NUMBER} />));
    await userEvent.type(await screen.findByLabelText(new RegExp(t.orders.paymentReference)), "SECRET-REF");
    await userEvent.click(screen.getByRole("button", { name: t.orders.cancelOrder }));
    await userEvent.type(within(screen.getByRole("dialog")).getByRole("textbox"), "Private reason");

    await endSession(client);

    await screen.findByRole("button", { name: t.orders.cancelOrder });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("SECRET-REF")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("Private reason")).not.toBeInTheDocument();
  });

  it("clears the category form", async () => {
    vi.stubGlobal("fetch", fetchRouter([{ match: /\/admin\/categories$/, handle: () => json(200, []) }]).fn);
    const { client } = renderBound(asAdmin(<AdminCategories />));
    const name = (await screen.findByLabelText(new RegExp(`^${t.categories.name}`))) as HTMLInputElement;
    await userEvent.type(name, "Secret category");

    await endSession(client);

    const again = (await screen.findByLabelText(new RegExp(`^${t.categories.name}`))) as HTMLInputElement;
    expect(again.value).toBe("");
  });

  it("does not report a decision that finishes after the session ended", async () => {
    let settle!: (response: Response) => void;
    const api = fetchRouter([
      { match: /\/admin\/shops\/s1$/, handle: () => json(200, adminShop("PendingApproval")) },
      { method: "POST", match: /\/approve$/, handle: () => new Promise<Response>((r) => (settle = r)) },
    ]);
    vi.stubGlobal("fetch", api.fn);
    const { client } = renderBound(asAdmin(<AdminShopDetail shopId="s1" />));
    await userEvent.click(await screen.findByRole("button", { name: t.shops.actions.approve }));
    await userEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: t.confirm.confirm }),
    );
    await waitFor(() => expect(api.count("POST", /approve$/)).toBe(1));

    await endSession(client);
    await act(async () => settle(json(200, adminShop("Active").shop)));

    expect(screen.queryByText(t.shops.results.approve)).not.toBeInTheDocument();
    // The late answer was not written into the new session's cache (the page reloaded the shop itself).
    expect(JSON.stringify(client.getQueryData(["admin", "shop", "s1"]) ?? {})).not.toContain("Active");
  });
});

describe("Administrator to Support on the same browser", () => {
  it("shows Support none of the administrator's dialogs, inputs or controls", async () => {
    let role: "admin" | "support" = "admin";
    const api = fetchRouter([
      {
        match: /\/me$/,
        handle: () =>
          json(
            200,
            role === "admin"
              ? me(["Administrator"], ADMIN_PERMISSIONS)
              : me(["Support"], SUPPORT_PERMISSIONS),
          ),
      },
      {
        match: new RegExp(`/admin/orders/${NUMBER}$`),
        handle: () =>
          json(200, order("PendingPayment", role === "admin" ? ["record-payment", "cancel"] : [])),
      },
    ]);
    vi.stubGlobal("fetch", api.fn);
    const client = createAppQueryClient();
    wrapWith(
      client,
      <SessionBound>
        <AdminShell permission={adminPermissions.orders}>
          <AdminOrderDetail orderNumber={NUMBER} />
        </AdminShell>
      </SessionBound>,
    );
    await userEvent.type(await screen.findByLabelText(new RegExp(t.orders.paymentReference)), "ADMIN-REF");
    await userEvent.click(screen.getByRole("button", { name: t.orders.cancelOrder }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: t.nav.categories })).toBeInTheDocument();

    role = "support";
    await endSession(client);

    expect(await screen.findByText(t.orders.readOnlyNote)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("ADMIN-REF")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.orders.recordPayment })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.orders.cancelOrder })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: t.nav.categories })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: t.nav.shops })).not.toBeInTheDocument();
  });
});

describe("switching between resources", () => {
  it("never carries one shop's decision dialog, reason or notice into another shop", async () => {
    const api = fetchRouter([
      {
        match: /\/admin\/shops\/s1$/,
        handle: () => json(200, adminShop("PendingApproval", { id: "s1", name: "Shop One" })),
      },
      {
        match: /\/admin\/shops\/s2$/,
        handle: () => json(200, adminShop("PendingApproval", { id: "s2", name: "Shop Two" })),
      },
    ]);
    vi.stubGlobal("fetch", api.fn);
    const view = wrapWith(createAppQueryClient(), asAdmin(<AdminShopDetail shopId="s1" />));
    await userEvent.click(await screen.findByRole("button", { name: t.shops.actions.reject }));
    await userEvent.type(screen.getByLabelText(t.confirm.reasonLabel), "Only for shop one");

    view.update(asAdmin(<AdminShopDetail shopId="s2" />));

    await screen.findByText("Shop Two");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue(/Only for shop one/)).not.toBeInTheDocument();
  });

  it("never carries one order's payment reference or cancellation dialog into another order", async () => {
    const api = fetchRouter([
      {
        match: /\/admin\/orders\/CS1$/,
        handle: () =>
          json(200, { ...order("PendingPayment", ["record-payment", "cancel"]), orderNumber: "CS1" }),
      },
      {
        match: /\/admin\/orders\/CS2$/,
        handle: () =>
          json(200, { ...order("PendingPayment", ["record-payment", "cancel"]), orderNumber: "CS2" }),
      },
    ]);
    vi.stubGlobal("fetch", api.fn);
    const view = wrapWith(createAppQueryClient(), asAdmin(<AdminOrderDetail orderNumber="CS1" />));
    await userEvent.type(await screen.findByLabelText(new RegExp(t.orders.paymentReference)), "REF-FOR-ONE");
    await userEvent.click(screen.getByRole("button", { name: t.orders.cancelOrder }));

    view.update(asAdmin(<AdminOrderDetail orderNumber="CS2" />));

    await screen.findByText(/CS2/);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("REF-FOR-ONE")).not.toBeInTheDocument();
  });
});

describe("an ordinary refresh is not a session change", () => {
  it("keeps what the administrator typed when the order is reloaded", async () => {
    let loads = 0;
    vi.stubGlobal(
      "fetch",
      fetchRouter([
        {
          match: new RegExp(`/admin/orders/${NUMBER}$`),
          handle: () => (loads++, json(200, order("PendingPayment", ["record-payment", "cancel"]))),
        },
      ]).fn,
    );
    const { client } = renderBound(asAdmin(<AdminOrderDetail orderNumber={NUMBER} />));
    await userEvent.type(await screen.findByLabelText(new RegExp(t.orders.paymentReference)), "KEEP-ME");

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["admin", "order", NUMBER] });
    });

    await waitFor(() => expect(loads).toBeGreaterThan(1));
    expect(screen.getByDisplayValue("KEEP-ME")).toBeInTheDocument();
  });

  it("keeps the reason typed in a dialog when the shop is reloaded", async () => {
    let loads = 0;
    vi.stubGlobal(
      "fetch",
      fetchRouter([
        { match: /\/admin\/shops\/s1$/, handle: () => (loads++, json(200, adminShop("PendingApproval"))) },
      ]).fn,
    );
    const { client } = renderBound(asAdmin(<AdminShopDetail shopId="s1" />));
    await userEvent.click(await screen.findByRole("button", { name: t.shops.actions.reject }));
    await userEvent.type(screen.getByLabelText(t.confirm.reasonLabel), "Still typing");

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["admin", "shop", "s1"] });
    });

    await waitFor(() => expect(loads).toBeGreaterThan(1));
    expect(screen.getByLabelText(t.confirm.reasonLabel)).toHaveValue("Still typing");
  });
});

// Keeps the helpers referenced in every branch of the suite above.
void [fireEvent, paged, problem];
