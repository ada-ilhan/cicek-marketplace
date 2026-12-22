import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages, locales } from "@/lib/i18n/messages";
import { noticeStore, rememberUnconfirmedSignOut } from "@/lib/signout-notice";
import { SessionNotice } from "./SessionNotice";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

afterEach(() => vi.restoreAllMocks());

beforeEach(() => {
  window.sessionStorage.clear();
  noticeStore.dismiss();
});

function renderNotice(locale: (typeof locales)[number] = "en") {
  const messages = getMessages(locale);
  render(
    <I18nProvider locale={locale} messages={messages}>
      <SessionNotice />
    </I18nProvider>,
  );
  return messages;
}

describe("SessionNotice", () => {
  it("renders nothing, but keeps its live region, when no unconfirmed sign-out is remembered", () => {
    renderNotice();

    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it.each(locales)("shows the notice once in %s and does not move focus", (locale) => {
    rememberUnconfirmedSignOut();
    const messages = renderNotice(locale);

    expect(screen.getByRole("status")).toHaveTextContent(messages.sessionNotice.signOutUnconfirmed);
    expect(screen.getByRole("status")).toHaveTextContent(messages.sessionNotice.signOutUnconfirmedTitle);
    expect(document.body).toHaveFocus();
  });

  it("forgets the hint once shown, so a reload does not show it again", () => {
    rememberUnconfirmedSignOut();
    renderNotice();
    expect(window.sessionStorage.length).toBe(0);
  });

  it("ignores any stored value other than the fixed word", () => {
    window.sessionStorage.setItem("cicek-signout-notice", "<b>anything</b>");
    renderNotice();

    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("can be dismissed", async () => {
    rememberUnconfirmedSignOut();
    const messages = renderNotice();

    await userEvent.click(screen.getByRole("button", { name: messages.sessionNotice.dismiss }));

    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("carries on silently when storage is blocked", () => {
    const blocked = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    renderNotice();

    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    blocked.mockRestore();
  });
});
