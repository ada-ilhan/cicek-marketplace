import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { getMessages } from "@/lib/i18n/messages";
import { AuthForm } from "./AuthForm";
import { registerSchema } from "./schemas";

const replace = vi.fn();
const navigation = vi.hoisted(() => ({ search: "next=/account" }));
// After signing in the page is left with a full navigation (see lib/hard-navigation.ts); `replace` records its target.
vi.mock("@/lib/hard-navigation", () => ({ hardNavigate: (path: string) => replace(path) }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
}));

const messages = getMessages("en");

function renderForm(mode: "login" | "register", homePath = "/account") {
  return render(
    <I18nProvider locale="en" messages={messages}>
      <QueryClientProvider client={new QueryClient()}>
        <AuthForm mode={mode} homePath={homePath} />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/problem+json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  replace.mockReset();
  navigation.search = "next=/account";
});

describe("AuthForm", () => {
  it("shows localized client-side validation errors without calling the server", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderForm("register");

    await userEvent.type(screen.getByLabelText(/Email/), "not-an-email");
    await userEvent.type(screen.getByLabelText(/Password/), "short");
    await userEvent.click(screen.getByRole("button", { name: messages.auth.submitRegister }));

    // Each message appears next to its field and once more in the error summary, which takes focus.
    expect(screen.getAllByText(messages.auth.errors.invalid_email)).toHaveLength(2);
    expect(screen.getAllByText(messages.auth.errors.password_too_short)).toHaveLength(2);
    expect(fetchMock).not.toHaveBeenCalled();
    const summary = screen.getByText(messages.auth.errorSummary).closest("[role=alert]");
    expect(summary).toHaveFocus();
    expect(screen.getByLabelText(/Email/)).toHaveAttribute("aria-invalid", "true");

    // Activating a summary entry moves focus to its field.
    await userEvent.click(screen.getAllByText(messages.auth.errors.invalid_email)[0]!);
    expect(screen.getByLabelText(/Email/)).toHaveFocus();
  });

  it("does not show the error summary when the form is valid", async () => {
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})));
    renderForm("login");
    await fillCredentials();
    await userEvent.click(screen.getByRole("button", { name: messages.auth.submitLogin }));
    expect(screen.queryByText(messages.auth.errorSummary)).not.toBeInTheDocument();
  });

  it("maps the API's invalid-credentials problem to a friendly alert", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(401, { status: 401, code: "auth.invalid_credentials" })),
    );
    renderForm("login");

    await userEvent.type(screen.getByLabelText(/Email/), "user@example.com");
    await userEvent.type(screen.getByLabelText(/Password/), "wrong-password");
    await userEvent.click(screen.getByRole("button", { name: messages.auth.submitLogin }));

    expect(await screen.findByRole("alert")).toHaveTextContent(messages.auth.errors.invalidCredentials);
    expect(replace).not.toHaveBeenCalled();
  });

  it("shows the unavailable message when the network fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    renderForm("login");

    await userEvent.type(screen.getByLabelText(/Email/), "user@example.com");
    await userEvent.type(screen.getByLabelText(/Password/), "some-password");
    await userEvent.click(screen.getByRole("button", { name: messages.auth.submitLogin }));

    expect(await screen.findByRole("alert")).toHaveTextContent(messages.auth.errors.unavailable);
  });

  it("navigates to the requested page after a successful login", async () => {
    const user = { id: "1", email: "user@example.com", roles: ["Customer"], permissions: [] };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ user }), { status: 200 })),
    );
    renderForm("login");

    await userEvent.type(screen.getByLabelText(/Email/), "user@example.com");
    await userEvent.type(screen.getByLabelText(/Password/), "correct-password");
    await userEvent.click(screen.getByRole("button", { name: messages.auth.submitLogin }));

    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/account"));
  });

  it.each([
    ["", "/seller"],
    ["next=//evil.example", "/seller"],
    ["next=https://evil.example", "/admin"],
    ["next=/seller/shops/1", "/admin"], // a valid next path wins over the portal home
  ])("falls back to the portal home for %j (home %s)", async (search, home) => {
    navigation.search = search;
    const user = { id: "1", email: "user@example.com", roles: ["Customer"], permissions: [] };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ user }), { status: 200 })),
    );
    renderForm("login", home);

    await userEvent.type(screen.getByLabelText(/Email/), "user@example.com");
    await userEvent.type(screen.getByLabelText(/Password/), "correct-password");
    await userEvent.click(screen.getByRole("button", { name: messages.auth.submitLogin }));

    const expected = search === "next=/seller/shops/1" ? "/seller/shops/1" : home;
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith(expected));
  });
});

/** A response the test settles itself, so request interleavings are forced without timers. */
function deferredResponse() {
  let settle!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

const signedInUser = { id: "1", email: "user@example.com", roles: ["Customer"], permissions: [] };

async function fillCredentials() {
  await userEvent.type(screen.getByLabelText(/Email/), "user@example.com");
  await userEvent.type(screen.getByLabelText(/Password/), "correct-password");
}

describe.each([
  ["login", "submitLogin"],
  ["register", "submitRegister"],
] as const)("AuthForm submission guard (%s)", (mode, buttonKey) => {
  const submitName = () => messages.auth[buttonKey];

  it("sends one request for rapid duplicate submit events", async () => {
    const pending = deferredResponse();
    const fetchMock = vi.fn().mockReturnValue(pending.promise);
    vi.stubGlobal("fetch", fetchMock);
    renderForm(mode);
    await fillCredentials();

    const form = screen.getByRole("button", { name: submitName() }).closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form); // the second event arrives before React has re-rendered

    expect(fetchMock).toHaveBeenCalledTimes(1);
    pending.settle(new Response(JSON.stringify({ user: signedInUser }), { status: 200 }));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  });

  it("cannot be bypassed by the Enter key while a request is pending", async () => {
    const pending = deferredResponse();
    const fetchMock = vi.fn().mockReturnValue(pending.promise);
    vi.stubGlobal("fetch", fetchMock);
    renderForm(mode);
    await fillCredentials();

    await userEvent.click(screen.getByRole("button", { name: submitName() }));
    await userEvent.type(screen.getByLabelText(/Password/), "{Enter}");
    await userEvent.click(screen.getByRole("button", { name: submitName() }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    pending.settle(new Response(JSON.stringify({ user: signedInUser }), { status: 200 }));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  });

  it("stays non-actionable after success, while the full-page navigation is pending", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ user: signedInUser }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    renderForm(mode);
    await fillCredentials();
    await userEvent.click(screen.getByRole("button", { name: submitName() }));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));

    const button = screen.getByRole("button", { name: submitName() });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(screen.getByLabelText(/Email/)).toHaveAttribute("readonly");
    expect(screen.getByLabelText(/Password/)).toHaveAttribute("readonly");

    fireEvent.submit(button.closest("form")!);
    await userEvent.type(screen.getByLabelText(/Password/), "{Enter}");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("permits a normal retry after a failed authentication", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(401, { status: 401, code: "auth.invalid_credentials" }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ user: signedInUser }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    renderForm(mode);
    await fillCredentials();

    await userEvent.click(screen.getByRole("button", { name: submitName() }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: submitName() })).toBeEnabled();
    expect(screen.getByLabelText(/Password/)).not.toHaveAttribute("readonly");
    expect(replace).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: submitName() }));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows a general message and releases the form when the navigation itself fails, without another request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ user: signedInUser }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    replace.mockImplementationOnce(() => {
      throw new Error("navigation blocked");
    });
    renderForm(mode);
    await fillCredentials();
    await userEvent.click(screen.getByRole("button", { name: submitName() }));

    expect(await screen.findByRole("alert")).toHaveTextContent(messages.auth.errors.generic);
    expect(fetchMock).toHaveBeenCalledTimes(1); // nothing was silently re-sent
    expect(screen.getByRole("button", { name: submitName() })).toBeEnabled();
  });

  it("is usable again when the page is restored from the back/forward cache", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ user: signedInUser }), { status: 200 })),
    );
    renderForm(mode);
    await fillCredentials();
    await userEvent.click(screen.getByRole("button", { name: submitName() }));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: submitName() })).toBeDisabled();

    act(() => {
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    });
    expect(screen.getByRole("button", { name: submitName() })).toBeEnabled();
  });

  it("does not show a retry countdown for a rate-limited refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: 429, code: "rate_limited" }), {
          status: 429,
          headers: { "Content-Type": "application/problem+json", "Retry-After": "42" },
        }),
      ),
    );
    renderForm(mode);
    await fillCredentials();
    await userEvent.click(screen.getByRole("button", { name: submitName() }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(messages.auth.errors.rateLimited);
    expect(alert.textContent).not.toMatch(/42/);
  });
});

describe("AuthForm registration link", () => {
  function renderLogin(registration: boolean) {
    return render(
      <I18nProvider locale="en" messages={messages}>
        <QueryClientProvider client={new QueryClient()}>
          <AuthForm mode="login" homePath="/admin" registration={registration} />
        </QueryClientProvider>
      </I18nProvider>,
    );
  }

  it("offers no registration link where the portal serves no registration (administrator portal)", () => {
    renderLogin(false);
    expect(screen.queryByRole("link", { name: messages.auth.switchToRegister })).not.toBeInTheDocument();
  });

  it("offers it where registration is served", () => {
    renderLogin(true);
    expect(screen.getByRole("link", { name: messages.auth.switchToRegister })).toHaveAttribute(
      "href",
      "/register",
    );
  });
});

describe("registerSchema", () => {
  it("trims the email and enforces password length bounds", () => {
    expect(registerSchema.safeParse({ email: " a@example.com ", password: "x".repeat(10) }).success).toBe(
      true,
    );
    expect(registerSchema.safeParse({ email: "a@example.com", password: "x".repeat(129) }).success).toBe(
      false,
    );
  });
});
