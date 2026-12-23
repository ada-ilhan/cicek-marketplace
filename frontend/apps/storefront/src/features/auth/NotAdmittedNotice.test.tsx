import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages } from "@/lib/i18n/messages";
import { NotAdmittedNotice } from "./NotAdmittedNotice";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh }) }));

const renewSession = vi.fn();
vi.mock("@/lib/session-coordinator", () => ({ renewSession: () => renewSession() }));

const messages = getMessages("en");

function renderNotice() {
  const client = new QueryClient();
  const clear = vi.spyOn(client, "clear");
  const view = render(
    <I18nProvider locale="en" messages={messages}>
      <QueryClientProvider client={client}>
        <NotAdmittedNotice redirectTo="/login" />
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { clear, view };
}

afterEach(() => {
  renewSession.mockReset();
  refresh.mockReset();
});

describe("NotAdmittedNotice", () => {
  it("renders no privileged content, only the explanation and a sign-out", () => {
    renewSession.mockReturnValue(new Promise(() => undefined));
    renderNotice();

    expect(screen.getByText(messages.account.notAdmittedTitle)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: messages.account.signOut })).toBeInTheDocument();
  });

  it("asks for one coordinated renewal and refreshes the page once when the session ended, without clearing the query cache", async () => {
    renewSession.mockResolvedValue("signed_out");
    const { clear, view } = renderNotice();

    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(renewSession).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled();

    // A re-render of the same notice must not start a second renewal (no loop where renewal is impossible).
    view.rerender(
      <I18nProvider locale="en" messages={messages}>
        <QueryClientProvider client={new QueryClient()}>
          <NotAdmittedNotice redirectTo="/login" />
        </QueryClientProvider>
      </I18nProvider>,
    );
    expect(renewSession).toHaveBeenCalledTimes(1);
  });

  it.each(["ready", "unavailable"] as const)(
    "keeps everything as it is when the renewal answers %s",
    async (outcome) => {
      renewSession.mockResolvedValue(outcome);
      const { clear } = renderNotice();

      await waitFor(() => expect(renewSession).toHaveBeenCalledTimes(1));
      expect(clear).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    },
  );
});
