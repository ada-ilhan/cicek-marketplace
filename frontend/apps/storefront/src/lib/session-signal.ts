/**
 * Tells the other tabs of this portal's origin that the browser's session changed (someone signed in, signed out or found the
 * session over), so a tab that stayed open drops what it cached for the previous session instead of showing it next to the
 * new one. The message carries nothing: no account, no token, no data. Each tab reloads under whatever session the browser
 * holds now, which is decided by the server on every request; this is only a nudge, never a source of truth.
 *
 * BroadcastChannel is scoped to the origin, so the customer, seller and administrator portals (separate origins) never hear
 * each other, and it never delivers a message to the context that sent it. Where it does not exist the signal is a no-op and
 * a tab simply keeps today's behaviour (it drops its cache when its next request is refused, or when the page is restored).
 */
const CHANNEL_NAME = "cicek-session";
const MESSAGE = "session-changed";

export type ChannelLike = Pick<
  BroadcastChannel,
  "postMessage" | "close" | "addEventListener" | "removeEventListener"
>;
export type OpenChannel = () => ChannelLike | undefined;

const openBrowserChannel: OpenChannel = () => {
  if (typeof BroadcastChannel === "undefined") return undefined;
  try {
    return new BroadcastChannel(CHANNEL_NAME);
  } catch {
    // Blocked or opaque-origin contexts can refuse to create one: the signal is a nudge, never a requirement.
    return undefined;
  }
};

export function announceSessionChange(open: OpenChannel = openBrowserChannel): void {
  const channel = open();
  if (!channel) return;
  channel.postMessage(MESSAGE);
  channel.close();
}

export function listenForSessionChange(
  onChange: () => void,
  open: OpenChannel = openBrowserChannel,
): () => void {
  const channel = open();
  if (!channel) return () => undefined;
  const onMessage = (event: Event) => {
    if ((event as MessageEvent).data === MESSAGE) onChange();
  };
  channel.addEventListener("message", onMessage);
  return () => {
    channel.removeEventListener("message", onMessage);
    channel.close();
  };
}
