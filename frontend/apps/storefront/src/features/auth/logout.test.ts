import { ApiError } from "@cicek/api-client";
import { authApi } from "./api";

function problem(status: number, code?: string) {
  return new Response(JSON.stringify({ status, ...(code ? { code } : {}) }), {
    status,
    headers: { "Content-Type": "application/problem+json" },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("authApi.logout", () => {
  it("is confirmed when the BFF answers 204", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(authApi.logout()).resolves.toBe("confirmed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("is unconfirmed only for the dedicated 503 answer that says the cookies were cleared", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problem(503, "session.logout_unconfirmed")));

    await expect(authApi.logout()).resolves.toBe("unconfirmed");
  });

  it.each([
    ["a generic 503 from elsewhere", () => Promise.resolve(problem(503, "service.unavailable"))],
    ["a rejected cross-site request", () => Promise.resolve(problem(403, "csrf.rejected"))],
    ["a server error", () => Promise.resolve(problem(500))],
    ["a network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("fails, and so never claims a sign-out, on %s", async (_, answer) => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(answer));

    await expect(authApi.logout()).rejects.toBeInstanceOf(ApiError);
  });

  it("is never sent twice: a failed sign-out is not replayed automatically", async () => {
    const fetchMock = vi.fn().mockResolvedValue(problem(503, "session.logout_unconfirmed"));
    vi.stubGlobal("fetch", fetchMock);

    await authApi.logout();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
