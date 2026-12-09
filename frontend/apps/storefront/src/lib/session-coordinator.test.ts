// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/** A stand-in for the browser's lock manager: exclusive, first come first served, released when the task settles. */
function lockManager() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request: (_name: string, task: () => Promise<unknown>) => {
      const run = tail.then(task);
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

// What the server and the shared cookie jar look like to every tab of one browser.
let accessTokenCurrent = false;
const store = new Map<string, string>();
let rotations = 0;
let requests: { path: string; method: string; body: unknown; headers: Headers }[] = [];
let respond: (path: string) => Response;

function server(path: string): Response {
  if (path === "/api/auth/refresh") {
    if (!accessTokenCurrent) {
      rotations++;
      accessTokenCurrent = true;
    }
    return new Response(null, { status: 204 });
  }
  return accessTokenCurrent
    ? Response.json({ ok: true })
    : Response.json({ code: "session.refresh_required" }, { status: 401 });
}

async function tab() {
  vi.resetModules(); // each tab has its own copy of the client; only the lock manager and cookies are shared
  const client = await import("./bff-client");
  const coordinator = await import("./session-coordinator");
  return { ...client, ...coordinator };
}

function useLocks(locks: ReturnType<typeof lockManager> | undefined) {
  vi.stubGlobal("navigator", { locks });
}

beforeEach(() => {
  accessTokenCurrent = false;
  rotations = 0;
  requests = [];
  respond = server;
  useLocks(lockManager());
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    requests.push({
      path,
      method: init.method ?? "GET",
      body: init.body,
      headers: new Headers(init.headers),
    });
    await Promise.resolve();
    return respond(path);
  });
});

const refreshCalls = () => requests.filter((request) => request.path === "/api/auth/refresh").length;

describe("renewing the session in the browser", () => {
  it("renews once for many requests of one tab and sends each of them once more", async () => {
    const { bffFetch } = await tab();

    await Promise.all([1, 2, 3].map((n) => bffFetch(`/api/bff/v1/data/${n}`)));

    expect(refreshCalls()).toBe(1);
    expect(rotations).toBe(1);
    expect(requests.filter((request) => request.path.startsWith("/api/bff/"))).toHaveLength(6);
  });

  it("rotates once when several tabs ask at the same time", async () => {
    const first = await tab();
    const second = await tab();

    await Promise.all([first.bffFetch("/api/bff/v1/data"), second.bffFetch("/api/bff/v1/data")]);

    expect(refreshCalls()).toBe(2);
    expect(rotations).toBe(1);
  });

  it("repeats a write unchanged, including its idempotency key", async () => {
    const { bffFetch } = await tab();

    await bffFetch("/api/bff/v1/checkout", {
      method: "POST",
      body: { note: "x" },
      headers: { "Idempotency-Key": "key-12345678" },
    });

    const writes = requests.filter((request) => request.path === "/api/bff/v1/checkout");
    expect(writes).toHaveLength(2);
    expect(writes[1]!.body).toBe(writes[0]!.body);
    expect(writes[1]!.headers.get("idempotency-key")).toBe("key-12345678");
  });

  it.each([
    [500, undefined],
    [503, "service.unavailable"],
    [401, undefined],
    [409, "concurrency.conflict"],
    [429, "rate_limited"],
  ])("never repeats a request that failed with %i %s", async (status, code) => {
    respond = () => Response.json({ code }, { status });
    const { bffFetch } = await tab();

    await expect(bffFetch("/api/bff/v1/checkout", { method: "POST" })).rejects.toMatchObject({ status });

    expect(requests).toHaveLength(1);
  });

  it("never repeats a request after a network failure", async () => {
    respond = () => {
      throw new TypeError("offline");
    };
    const { bffFetch } = await tab();

    await expect(bffFetch("/api/bff/v1/checkout", { method: "POST" })).rejects.toMatchObject({
      kind: "network",
    });

    expect(requests).toHaveLength(1);
  });

  it("gives up after one repetition instead of looping", async () => {
    respond = (path) =>
      path === "/api/auth/refresh"
        ? new Response(null, { status: 204 })
        : Response.json({ code: "session.refresh_required" }, { status: 401 });
    const { bffFetch } = await tab();

    await expect(bffFetch("/api/bff/v1/data")).rejects.toMatchObject({ status: 401 });

    expect(requests).toHaveLength(3);
  });

  it.each([
    [401, 401],
    [503, 503],
  ])("does not repeat the request when renewal answers %i", async (renewal, expected) => {
    respond = (path) =>
      path === "/api/auth/refresh" ? new Response(null, { status: renewal }) : server(path);
    const { bffFetch } = await tab();

    await expect(bffFetch("/api/bff/v1/data")).rejects.toMatchObject({ status: expected });

    expect(requests.filter((request) => request.path === "/api/bff/v1/data")).toHaveLength(1);
  });

  it("releases the lock when a renewal fails, so the next one can run", async () => {
    let failing = true;
    respond = (path) => {
      if (failing && path === "/api/auth/refresh") throw new TypeError("offline");
      return server(path);
    };
    const { renewSession } = await tab();

    expect(await renewSession()).toBe("unavailable");
    failing = false;
    expect(await renewSession()).toBe("ready");
  });

  it("makes sign-out wait for a renewal that is under way in another tab", async () => {
    const order: string[] = [];
    vi.stubGlobal("fetch", async () => {
      await new Promise((resolve) => setTimeout(resolve, 20)); // a slow renewal
      order.push("renewal answered");
      return new Response(null, { status: 204 });
    });
    const first = await tab();
    const second = await tab();

    await Promise.all([
      first.renewSession(),
      second.withSessionLock(async () => {
        order.push("signing out");
      }),
    ]);

    expect(order).toEqual(["renewal answered", "signing out"]);
  });
  it("sends the renewal so that it completes even if its page goes away", async () => {
    const sent: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
      sent.push(init);
      return new Response(null, { status: 204 });
    });
    const { renewSession } = await tab();

    await renewSession();

    expect(sent[0]).toMatchObject({ method: "POST", keepalive: true });
    expect(store.size).toBe(0);
  });

  it("waits for the answer of a renewal whose tab went away before changing the session", async () => {
    vi.useFakeTimers();
    store.set("cicek-session-renewal-started", String(Date.now() - 1_000)); // started by a tab that is gone
    const { renewSession } = await tab();

    const renewal = renewSession();
    await vi.advanceTimersByTimeAsync(3_900);
    expect(refreshCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);

    expect(await renewal).toBe("ready");
    expect(refreshCalls()).toBe(1);
    expect(store.size).toBe(0);
    vi.useRealTimers();
  });

  it("does not wait for a marker that is older than any answer could be", async () => {
    store.set("cicek-session-renewal-started", String(Date.now() - 60_000));
    const { renewSession } = await tab();

    expect(await renewSession()).toBe("ready");
  });

  it("does not renew at all where tabs cannot be coordinated", async () => {
    useLocks(undefined);
    const { bffFetch } = await tab();

    await expect(bffFetch("/api/bff/v1/data")).rejects.toMatchObject({ status: 401 });

    expect(refreshCalls()).toBe(0);
    expect(rotations).toBe(0);
  });
});
