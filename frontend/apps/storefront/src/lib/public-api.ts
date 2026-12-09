import "server-only";
import { createApiClient } from "@cicek/api-client";
import { headers } from "next/headers";
import { clientAddressHeaders } from "./client-address";
import { serverConfig } from "./server-config";

export type Loaded<T> = { ok: true; data: T } | { ok: false; status: number; traceId?: string | undefined };

/** Server rendering fetches on behalf of a visitor, so the API must count the request against that visitor. */
const fetchForVisitor: typeof globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  for (const [name, value] of Object.entries(clientAddressHeaders(await headers()))) {
    request.headers.set(name, value);
  }
  return fetch(request);
};

/** API client for anonymous, public catalogue reads from server components (no session involved). */
export function publicApi() {
  return createApiClient({ baseUrl: serverConfig().apiBaseUrl, fetch: fetchForVisitor });
}

/** Runs a public API call and converts failures (including network errors) into a renderable result. */
export async function load<T>(
  call: () => Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<Loaded<T>> {
  try {
    const { data, error, response } = await call();
    if (response.ok && data !== undefined) return { ok: true, data };
    const traceId =
      typeof error === "object" && error !== null && "traceId" in error ? String(error.traceId) : undefined;
    return { ok: false, status: response.status, traceId };
  } catch {
    return { ok: false, status: 503 };
  }
}
