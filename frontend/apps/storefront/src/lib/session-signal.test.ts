import { announceSessionChange, listenForSessionChange, type ChannelLike } from "./session-signal";

/** Two ends of one channel name, like two tabs; a context never hears its own message. */
function fakeChannels() {
  const ends: Array<{ listeners: Set<(e: Event) => void>; closed: boolean }> = [];
  const open = (): ChannelLike => {
    const end = { listeners: new Set<(e: Event) => void>(), closed: false };
    ends.push(end);
    return {
      postMessage: (data: unknown) => {
        for (const other of ends) {
          if (other !== end && !other.closed) other.listeners.forEach((l) => l({ data } as unknown as Event));
        }
      },
      close: () => void (end.closed = true),
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) =>
        void end.listeners.add(listener as (e: Event) => void),
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) =>
        void end.listeners.delete(listener as (e: Event) => void),
    } as ChannelLike;
  };
  return { open, ends };
}

describe("session signal between tabs", () => {
  it("tells another tab that the session changed, without carrying anything but the fact", () => {
    const { open } = fakeChannels();
    const heard: unknown[] = [];
    const sent: unknown[] = [];
    const stop = listenForSessionChange(() => heard.push("changed"), open);

    announceSessionChange(() => {
      const channel = open()!;
      return {
        ...channel,
        postMessage: (data: unknown) => (sent.push(data), channel.postMessage(data)),
      } as ChannelLike;
    });

    expect(heard).toEqual(["changed"]);
    expect(sent).toEqual(["session-changed"]);
    stop();
  });

  it("ignores messages that are not the session signal", () => {
    const { open } = fakeChannels();
    let heard = 0;
    const stop = listenForSessionChange(() => (heard += 1), open);
    const other = open()!;
    other.postMessage("something else");
    other.postMessage({ account: "a@example.com" });
    stop();

    expect(heard).toBe(0);
  });

  it("stops listening and releases the channel when the tab's provider goes away", () => {
    const { open, ends } = fakeChannels();
    let heard = 0;
    const stop = listenForSessionChange(() => (heard += 1), open);
    stop();
    announceSessionChange(open);

    expect(heard).toBe(0);
    expect(ends[0]!.closed).toBe(true);
  });

  it("is a harmless no-op where creating a channel throws (blocked or opaque-origin contexts)", () => {
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        constructor() {
          throw new DOMException("blocked", "SecurityError");
        }
      },
    );
    try {
      expect(() => announceSessionChange()).not.toThrow();
      expect(() => listenForSessionChange(() => undefined)()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("is a harmless no-op where BroadcastChannel does not exist", () => {
    expect(() => announceSessionChange(() => undefined)).not.toThrow();
    expect(() =>
      listenForSessionChange(
        () => undefined,
        () => undefined,
      )(),
    ).not.toThrow();
  });
});
