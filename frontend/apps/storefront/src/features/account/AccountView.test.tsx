import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages } from "@/lib/i18n/messages";
import { consumeUnconfirmedSignOut } from "@/lib/signout-notice";
import { AccountView } from "./AccountView";

const replace = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, refresh }),
}));

const messages = getMessages("en");
const me = { id: "u", email: "u@example.test", roles: ["Customer"], permissions: [] };

function answer(path: string, logout: () => Promise<Response>) {
  return path.endsWith("/logout")
    ? logout()
    : Promise.resolve(Response.json(me, { headers: { "Content-Type": "application/json" } }));
}

function renderAccount(logout: () => Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string) => answer(path, logout)),
  );
  const client = new QueryClient();
  const clear = vi.spyOn(client, "clear");
  render(
    <I18nProvider locale="en" messages={messages}>
      <QueryClientProvider client={client}>
        <AccountView />
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { clear };
}

async function clickSignOut() {
  await userEvent.click(await screen.findByRole("button", { name: messages.account.signOut }));
}

beforeEach(() => window.sessionStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  replace.mockReset();
  refresh.mockReset();
});

describe("AccountView sign-out", () => {
  it("leaves quietly when the server confirmed the sign-out", async () => {
    const { clear } = renderAccount(() => Promise.resolve(new Response(null, { status: 204 })));

    await clickSignOut();

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(clear).toHaveBeenCalled();
    expect(consumeUnconfirmedSignOut()).toBe(false);
  });

  it("leaves, and leaves the unconfirmed-revocation notice behind, when the cookies are cleared but the server could not confirm", async () => {
    const { clear } = renderAccount(() =>
      Promise.resolve(
        new Response(JSON.stringify({ status: 503, code: "session.logout_unconfirmed" }), {
          status: 503,
          headers: { "Content-Type": "application/problem+json" },
        }),
      ),
    );

    await clickSignOut();

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(clear).toHaveBeenCalled();
    expect(consumeUnconfirmedSignOut()).toBe(true);
  });

  it("stays signed in, with an error and no navigation, when the sign-out never reached the BFF", async () => {
    const { clear } = renderAccount(() => Promise.reject(new TypeError("Failed to fetch")));

    await clickSignOut();

    expect(await screen.findByRole("alert")).toHaveTextContent(messages.account.signOutFailed);
    expect(replace).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(consumeUnconfirmedSignOut()).toBe(false);
    expect(screen.getByRole("button", { name: messages.account.signOut })).toBeEnabled();
  });
});

describe("AccountView not-admitted identity", () => {
  it("offers only the sign-out when the portal refuses the identity, without a retry", async () => {
    const fetchMock = vi.fn((path: string) =>
      Promise.resolve(
        path.endsWith("/me")
          ? new Response(JSON.stringify({ status: 403, code: "portal.not_admitted" }), {
              status: 403,
              headers: { "Content-Type": "application/problem+json" },
            })
          : new Response(null, { status: 204 }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <I18nProvider locale="en" messages={messages}>
        <QueryClientProvider client={new QueryClient()}>
          <AccountView />
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(await screen.findByText(messages.account.notAdmittedTitle)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: messages.account.signOut })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: messages.account.retry })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
