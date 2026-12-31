import { ApiError } from "@cicek/api-client";
import { MutationObserver as QueryMutationObserver, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CheckoutForm } from "@/features/cart/CheckoutForm";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages } from "@/lib/i18n/messages";
import { createAppQueryClient, endClientSession, sessionEpoch } from "./query-client";
import { SessionBound } from "./SessionBound";

const messages = getMessages("en");
const t = messages.market;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => vi.unstubAllGlobals());

function renderCheckout() {
  const client = createAppQueryClient();
  // What the signed-in page holds: the cart answer. Without cached private data a "not signed in" answer resets nothing.
  client.setQueryData(["cart"], { shops: ["customer A"] });
  render(
    <I18nProvider locale="en" messages={messages}>
      <QueryClientProvider client={client}>
        <SessionBound>
          <CheckoutForm />
        </SessionBound>
      </QueryClientProvider>
    </I18nProvider>,
  );
  return client;
}

async function fillValid() {
  await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.recipientName)), "Customer A");
  await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.recipientPhone)), "+90 555 000 00 00");
  await userEvent.type(screen.getByLabelText(new RegExp(`^${t.checkout.addressLine}`)), "Street of A 5");
  await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.district)), "District");
  await userEvent.type(screen.getByLabelText(new RegExp(`^${t.checkout.city}`)), "City");
  await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.deliveryDate)), "2030-02-14");
  await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.giftMessage)), "secret note for A");
}

const keyOf = (fetchMock: ReturnType<typeof vi.fn>, call: number) =>
  (fetchMock.mock.calls[call]![1] as RequestInit & { headers: Record<string, string> }).headers[
    "Idempotency-Key"
  ];

describe("private checkout state and the end of a session", () => {
  it("shows the next account an empty form: no details, no message, no error, no lock", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network down")));
    const client = renderCheckout();
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));
    await screen.findByText(t.checkout.uncertain);
    expect(screen.getByLabelText(new RegExp(t.checkout.addressLine))).toHaveValue("Street of A 5");

    await act(async () => {
      await endClientSession(client);
    });

    expect(screen.getByLabelText(new RegExp(t.checkout.recipientName))).toHaveValue("");
    expect(screen.getByLabelText(new RegExp(`^${t.checkout.addressLine}`))).toHaveValue("");
    expect(screen.getByLabelText(new RegExp(t.checkout.giftMessage))).toHaveValue("");
    expect(screen.getByLabelText(new RegExp(t.checkout.addressLine))).not.toHaveAttribute("readonly");
    expect(screen.queryByText(t.checkout.uncertain)).not.toBeInTheDocument();
  });

  it("does not show the order links of the previous account after a finished checkout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json(200, {
          checkoutId: "c1",
          total: 100,
          currency: "TRY",
          replayed: false,
          orders: [{ orderNumber: "CS261013-AB12CD", shopName: "Shop of A" }],
        }),
      ),
    );
    const client = renderCheckout();
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));
    expect(await screen.findByText("CS261013-AB12CD")).toBeInTheDocument();

    await act(async () => {
      await endClientSession(client);
    });

    expect(screen.queryByText("CS261013-AB12CD")).not.toBeInTheDocument();
    expect(screen.queryByText(t.checkout.successTitle)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.checkout.submit })).toBeInTheDocument();
  });

  it("never reuses the idempotency key of the previous session for the next logical checkout", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("network down"));
    vi.stubGlobal("fetch", fetchMock);
    const client = renderCheckout();
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));
    await screen.findByText(t.checkout.uncertain);

    await act(async () => {
      await endClientSession(client);
    });
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    expect(keyOf(fetchMock, 1)).not.toBe(keyOf(fetchMock, 0));
  });

  it("drops the answer of a checkout that settles after the session ended, without claiming it failed", async () => {
    let settle!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => new Promise<Response>((resolve) => (settle = resolve))),
    );
    const client = renderCheckout();
    await fillValid();
    await userEvent.click(screen.getByRole("button", { name: t.checkout.submit }));
    await waitFor(() => expect(settle).toBeDefined());

    await act(async () => {
      await endClientSession(client);
    });
    await act(async () => {
      settle(
        json(200, {
          checkoutId: "c1",
          total: 100,
          currency: "TRY",
          replayed: false,
          orders: [{ orderNumber: "CS261013-AB12CD", shopName: "Shop of A" }],
        }),
      );
    });

    // Nothing of the old attempt is shown, and nothing says the order failed: it was committed on the server.
    expect(screen.queryByText("CS261013-AB12CD")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText(new RegExp(t.checkout.recipientName))).toHaveValue("");
  });

  it("keeps an active form while the session is only renewed (no session change is announced)", async () => {
    const client = renderCheckout();
    await userEvent.type(screen.getByLabelText(new RegExp(t.checkout.recipientName)), "Customer A");

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["cart"] });
    });

    expect(sessionEpoch(client)).toBe(0);
    expect(screen.getByLabelText(new RegExp(t.checkout.recipientName))).toHaveValue("Customer A");
  });
});

describe("mutations and the end of a session", () => {
  it("forgets mutation variables, answers and errors with the session", async () => {
    const client = createAppQueryClient();
    const observer = new QueryMutationObserver(client, {
      mutationFn: async (variables: { address: string }) => ({ orderNumber: "CS-1", to: variables.address }),
    });
    await observer.mutate({ address: "Street of A 5" });
    expect(client.getMutationCache().getAll()).toHaveLength(1);

    await endClientSession(client);

    expect(client.getMutationCache().getAll()).toHaveLength(0);
  });

  it("ends the session when a mutation is refused for lack of a session while private data is cached", async () => {
    const client = createAppQueryClient();
    client.setQueryData(["orders"], [{ orderNumber: "CS-1" }]);
    const observer = new QueryMutationObserver(client, {
      mutationFn: () =>
        Promise.reject(new ApiError({ kind: "unauthorized", status: 401, message: "no session" })),
    });
    await observer.mutate().catch(() => undefined);

    await waitFor(() => expect(client.getQueryData(["orders"])).toBeUndefined());
    expect(sessionEpoch(client)).toBe(1);
  });

  it("does not end anything for a mutation refused with another error, or when nothing private is cached", async () => {
    const client = createAppQueryClient();
    client.setQueryData(["orders"], [{ orderNumber: "CS-1" }]);
    await new QueryMutationObserver(client, {
      mutationFn: () => Promise.reject(new ApiError({ kind: "conflict", status: 409, message: "x" })),
    })
      .mutate()
      .catch(() => undefined);
    const empty = createAppQueryClient();
    await new QueryMutationObserver(empty, {
      mutationFn: () =>
        Promise.reject(new ApiError({ kind: "unauthorized", status: 401, message: "no session" })),
    })
      .mutate()
      .catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(client.getQueryData(["orders"])).toBeDefined();
    expect(sessionEpoch(client)).toBe(0);
    expect(sessionEpoch(empty)).toBe(0);
  });
});
