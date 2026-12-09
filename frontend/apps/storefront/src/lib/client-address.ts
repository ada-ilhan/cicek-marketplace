import "server-only";
import { isIP } from "node:net";
import { serverConfig } from "./server-config";

/**
 * The client's address as reported by the reverse proxies in front of this app. Each trusted proxy appends the peer it
 * saw to X-Forwarded-For, so with N trusted proxies only the N-th entry from the right is reliable; everything left of
 * it was supplied by the client. With no trusted proxy (the default) the header is never believed.
 */
export function clientAddress(forwardedFor: string | null, trustedProxyHops: number): string | null {
  if (trustedProxyHops < 1 || !forwardedFor) return null;
  const entries = forwardedFor.split(",");
  const candidate = entries[entries.length - trustedProxyHops]?.trim();
  return candidate && isIP(candidate) ? candidate : null;
}

/** The header that tells the API which client to count a request against; empty when that is not reliably known. */
export function clientAddressHeaders(incoming: Headers): Record<string, string> {
  const address = clientAddress(incoming.get("x-forwarded-for"), serverConfig().trustedProxyHops);
  return address ? { "X-Forwarded-For": address } : {};
}
