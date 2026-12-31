import { render, screen, waitFor } from "@testing-library/react";
import { useCurrentUser } from "@/features/auth/api";
import { getMessages } from "@/lib/i18n/messages";
import { announceSessionChange } from "@/lib/session-signal";
import { Providers } from "./providers";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function WhoAmI() {
  const me = useCurrentUser();
  return <p data-testid="who">{me.data?.email ?? "nobody"}</p>;
}

/** What each tab does: the real Providers (client, signal listener, page-restore handler) around a view that shows the account. */
function mount(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("fetch", fetchMock);
  return render(
    <Providers locale="en" messages={getMessages("en")}>
      <WhoAmI />
    </Providers>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("Providers wiring", () => {
  it("drops what this tab cached for the previous session when another tab announces a session change", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, { email: "a@example.com", permissions: [] }))
      .mockResolvedValue(json(200, { email: "b@example.com", permissions: [] }));
    mount(fetchMock);
    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("a@example.com"));

    announceSessionChange(); // another tab signed in as someone else (a different BroadcastChannel object, same name)

    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("b@example.com"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never shows the previous account again when the new session is not signed in", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, { email: "a@example.com", permissions: [] }))
      .mockResolvedValue(json(401, { status: 401, code: "unauthorized", title: "x" }));
    mount(fetchMock);
    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("a@example.com"));

    announceSessionChange();

    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("nobody"));
  });

  it("reloads the views of a page that comes back from the back/forward cache", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, { email: "a@example.com", permissions: [] }))
      .mockResolvedValue(json(200, { email: "b@example.com", permissions: [] }));
    mount(fetchMock);
    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("a@example.com"));

    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));

    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("b@example.com"));
  });

  it("leaves a normal page show alone", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, { email: "a@example.com", permissions: [] }));
    mount(fetchMock);
    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("a@example.com"));

    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
