import { ApiError } from "@cicek/api-client";
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { createAppQueryClient, resetOnRestoredPage } from "./query-client";
import { useCurrentUser } from "@/features/auth/api";

afterEach(() => vi.unstubAllGlobals());

const unauthorized = () => new ApiError({ kind: "unauthorized", status: 401, message: "no session" });

/** Renders what the signed-in header renders: the current user's email, straight from the shared query cache. */
function WhoAmI() {
  const me = useCurrentUser();
  return <p data-testid="who">{me.data?.email ?? "nobody"}</p>;
}

describe("query cache and the end of a session", () => {
  it("drops every cached answer when a request is refused for lack of a session", async () => {
    const client = createAppQueryClient();
    client.setQueryData(["current-user"], { email: "a@example.com" });
    client.setQueryData(["cart"], { shops: ["a"] });

    await expect(
      client.fetchQuery({
        queryKey: ["orders", 1],
        queryFn: () => Promise.reject(unauthorized()),
        retry: false,
      }),
    ).rejects.toBeInstanceOf(ApiError);
    await Promise.resolve();

    await waitFor(() => {
      expect(client.getQueryData(["current-user"])).toBeUndefined();
      expect(client.getQueryData(["cart"])).toBeUndefined();
    });
  });

  it("keeps everything when the cache holds nothing (an anonymous visitor's 401) or the failure is not a missing session", async () => {
    const empty = createAppQueryClient();
    await expect(
      empty.fetchQuery({
        queryKey: ["current-user"],
        queryFn: () => Promise.reject(unauthorized()),
        retry: false,
      }),
    ).rejects.toBeInstanceOf(ApiError);

    const client = createAppQueryClient();
    client.setQueryData(["cart"], { shops: ["a"] });
    for (const error of [
      new ApiError({ kind: "unavailable", status: 503, message: "down" }),
      new ApiError({ kind: "not_found", status: 404, message: "gone" }),
      new ApiError({ kind: "forbidden", status: 403, message: "no" }),
    ]) {
      await expect(
        client.fetchQuery({
          queryKey: ["x", error.status],
          queryFn: () => Promise.reject(error),
          retry: false,
        }),
      ).rejects.toBeInstanceOf(ApiError);
    }
    await Promise.resolve();
    expect(client.getQueryData(["cart"])).toEqual({ shops: ["a"] });
  });

  it("a successful reload keeps unrelated valid state", async () => {
    const client = createAppQueryClient();
    client.setQueryData(["cart"], { shops: ["a"] });
    await client.fetchQuery({
      queryKey: ["orders", 1],
      queryFn: () => Promise.resolve({ items: [] }),
      retry: false,
    });
    await Promise.resolve();
    expect(client.getQueryData(["cart"])).toEqual({ shops: ["a"] });
  });

  it("never renders the previous account after its session ended, not even for one frame", async () => {
    const seen: string[] = [];
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => {
        call += 1;
        return Promise.resolve(
          call === 1
            ? new Response(JSON.stringify({ email: "a@example.com", permissions: [] }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              })
            : new Response(JSON.stringify({ status: 401, code: "unauthorized", title: "x" }), {
                status: 401,
                headers: { "Content-Type": "application/json" },
              }),
        );
      }),
    );
    const client = createAppQueryClient();
    const observer = new MutationObserver(() => seen.push(screen.getByTestId("who").textContent ?? ""));
    render(
      <QueryClientProvider client={client}>
        <WhoAmI />
      </QueryClientProvider>,
    );
    observer.observe(screen.getByTestId("who"), { childList: true, characterData: true, subtree: true });
    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("a@example.com"));

    // The session ends; the next request (of any view) is refused.
    await client.invalidateQueries({ queryKey: ["current-user"] });
    await expect(
      client.fetchQuery({
        queryKey: ["orders", 9],
        queryFn: () => Promise.reject(unauthorized()),
        retry: false,
      }),
    ).rejects.toBeInstanceOf(ApiError);

    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("nobody"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    observer.disconnect();
    // After the first appearance of the account, once it is gone it never comes back.
    const firstGone = seen.indexOf("nobody");
    expect(firstGone).toBeGreaterThanOrEqual(0);
    expect(seen.slice(firstGone)).not.toContain("a@example.com");
  });
});

describe("restored pages", () => {
  it("reload private data when a page comes back from the back/forward cache, and only then", () => {
    const client = createAppQueryClient();
    client.setQueryData(["cart"], { shops: ["a"] });
    const listeners = new Map<string, (event: Event) => void>();
    const target = {
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject) =>
        listeners.set(type, listener as (event: Event) => void),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const stop = resetOnRestoredPage(client, target);

    listeners.get("pageshow")!({ persisted: false } as unknown as Event);
    expect(client.getQueryData(["cart"])).toEqual({ shops: ["a"] });
    listeners.get("pageshow")!({ persisted: true } as unknown as Event);
    expect(client.getQueryData(["cart"])).toBeUndefined();

    stop();
    expect(listeners.size).toBe(0);
  });
});

describe("a session that stays refused", () => {
  it("starts one reset, not a storm, while an active view keeps answering 401 next to one that succeeds", async () => {
    const client = createAppQueryClient();
    let okCalls = 0;
    let badCalls = 0;
    const ok = new QueryObserver(client, {
      queryKey: ["ok"],
      queryFn: () => Promise.resolve(++okCalls),
      retry: false,
    });
    const bad = new QueryObserver(client, {
      queryKey: ["bad"],
      queryFn: () => {
        badCalls += 1;
        return Promise.reject(unauthorized());
      },
      retry: false,
    });
    const stops = [ok.subscribe(() => undefined), bad.subscribe(() => undefined)];

    await waitFor(() => expect(badCalls).toBeGreaterThanOrEqual(2)); // first load, then the reset's reload
    await new Promise((resolve) => setTimeout(resolve, 50));
    stops.forEach((stop) => stop());

    expect(badCalls).toBeLessThanOrEqual(3);
    expect(okCalls).toBeLessThanOrEqual(3);
  });
});
