import { ApiError } from "@cicek/api-client";
import {
  MutationObserver as QueryMutationObserver,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import {
  createAppQueryClient,
  clearClientSession,
  endClientSession,
  resetOnRestoredPage,
  sessionBoundWrites,
  sessionEpoch,
} from "./query-client";
import { listenForSessionChange } from "./session-signal";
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
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sessionEpoch(empty)).toBe(0); // nothing was dropped, nothing was announced to other tabs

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
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.getQueryData(["cart"])).toEqual({ shops: ["a"] });
    expect(sessionEpoch(client)).toBe(0);
  });

  it("a successful reload keeps unrelated valid state", async () => {
    const client = createAppQueryClient();
    client.setQueryData(["cart"], { shops: ["a"] });
    await client.fetchQuery({
      queryKey: ["orders", 1],
      queryFn: () => Promise.resolve({ items: [] }),
      retry: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.getQueryData(["cart"])).toEqual({ shops: ["a"] });
    expect(sessionEpoch(client)).toBe(0);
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

describe("answers that arrive after the session was reset", () => {
  /** A request that is still open when the session ends, answered later by the test. */
  function held<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("does not let a late 200 of the previous account repopulate a query that was reset meanwhile", async () => {
    const client = createAppQueryClient();
    const late = held<string>();
    let calls = 0;
    const observer = new QueryObserver(client, {
      queryKey: ["orders", "mine"],
      queryFn: () => {
        calls += 1;
        return calls === 1 ? late.promise : Promise.reject(unauthorized());
      },
      retry: false,
    });
    const stop = observer.subscribe(() => undefined);
    await waitFor(() => expect(calls).toBe(1)); // account A's request is in flight

    await endClientSession(client); // the session ended
    late.resolve("orders of account A"); // ... and the old answer arrives afterwards
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop();

    expect(client.getQueryData(["orders", "mine"])).toBeUndefined();
  });

  it("cannot make a mutation that finishes after the reset write the previous account's answer into the cache", async () => {
    const client = createAppQueryClient();
    const late = held<{ owner: string }>();
    const session = sessionBoundWrites(client);
    const mutation = new QueryMutationObserver(client, {
      mutationFn: () => late.promise,
      onMutate: session.onMutate,
      onSuccess: (cart, _vars, startedIn) => session.writeAnswer(startedIn, ["cart"], cart),
    });
    const done = mutation.mutate(undefined);
    await endClientSession(client); // the session ended while the mutation was in flight
    late.resolve({ owner: "account A" });
    await done;

    expect(client.getQueryData(["cart"])).toBeUndefined();
  });
  it("also ends the epoch when the person signs out, so a mutation still in flight cannot refill the cleared cache", async () => {
    const client = createAppQueryClient();
    const late = held<{ owner: string }>();
    const session = sessionBoundWrites(client);
    const mutation = new QueryMutationObserver(client, {
      mutationFn: () => late.promise,
      onMutate: session.onMutate,
      onSuccess: (cart, _vars, startedIn) => session.writeAnswer(startedIn, ["cart"], cart),
    });
    const done = mutation.mutate(undefined);
    clearClientSession(client);
    late.resolve({ owner: "account A" });
    await done;

    expect(client.getQueryData(["cart"])).toBeUndefined();
  });

  it("keeps the answer of a mutation that finishes within the same session (a renewed session never moves the epoch)", async () => {
    const client = createAppQueryClient();
    const session = sessionBoundWrites(client);
    const mutation = new QueryMutationObserver(client, {
      mutationFn: () => Promise.resolve({ owner: "account A" }),
      onMutate: session.onMutate,
      onSuccess: (cart, _vars, startedIn) => session.writeAnswer(startedIn, ["cart"], cart),
    });
    await mutation.mutate(undefined);

    expect(client.getQueryData(["cart"])).toEqual({ owner: "account A" });
  });
});

describe("two tabs that both hold a dead session", () => {
  it("do not keep resetting each other: a refusal during a reset neither starts nor announces another one", async () => {
    // Real BroadcastChannel between two clients of one process: the same wiring as two tabs (Providers + 401 announce).
    const tabs = [createAppQueryClient(), createAppQueryClient()];
    const refused = [0, 0];
    const stops: Array<() => void> = [];
    tabs.forEach((client, index) => {
      const publicAnswer = new QueryObserver(client, {
        queryKey: ["catalogue"],
        queryFn: () => "public",
        retry: false,
      });
      const privateAnswer = new QueryObserver(client, {
        queryKey: ["me"],
        queryFn: () => {
          refused[index]! += 1;
          return Promise.reject(unauthorized());
        },
        retry: false,
      });
      stops.push(
        publicAnswer.subscribe(() => undefined),
        privateAnswer.subscribe(() => undefined),
      );
      stops.push(listenForSessionChange(() => void endClientSession(client)));
    });

    await new Promise((resolve) => setTimeout(resolve, 300));
    stops.forEach((stop) => stop());

    // A handful of requests at most (first load, the reset reload, one per tab told by the other); never a lap after lap.
    expect(refused[0]!).toBeLessThanOrEqual(4);
    expect(refused[1]!).toBeLessThanOrEqual(4);
  });
});
