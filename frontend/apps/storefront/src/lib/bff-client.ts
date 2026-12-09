import { networkError, toApiError } from "@cicek/api-client";
import { SESSION_REFRESH_REQUIRED } from "./session-contract";
import { renewSession } from "./session-coordinator";

/**
 * Browser-side fetch to this app's BFF routes (same origin; cookies sent automatically). Every failure
 * is thrown as an ApiError, so components handle one error type.
 */
export async function bffFetch<T>(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  return send<T>(path, {
    method: init.method ?? "GET",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

/** Uploads one file as multipart/form-data (the browser sets the boundary; no JSON content type). */
export async function bffUpload<T>(path: string, file: File): Promise<T> {
  const form = new FormData();
  form.append("file", file, file.name);
  return send<T>(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    body: form,
  });
}

/**
 * Sends a request and, only when the BFF says it was refused for lack of a current access token (so nothing was
 * executed), renews the session and sends it once more, unchanged. No other failure is ever replayed: after a network
 * error or a server error the operation may already have happened.
 */
async function send<T>(path: string, request: RequestInit): Promise<T> {
  let answer = await exchange(path, request);

  if (answer.status === 401 && codeOf(answer.payload) === SESSION_REFRESH_REQUIRED) {
    const outcome = await renewSession();
    if (outcome === "unavailable") {
      throw toApiError(503, {
        title: "The service is temporarily unavailable.",
        code: "service.unavailable",
      });
    }
    if (outcome === "ready") answer = await exchange(path, request);
  }

  if (answer.status === 204) return undefined as T;
  if (!answer.ok) throw toApiError(answer.status, answer.payload);
  return answer.payload as T;
}

async function exchange(path: string, request: RequestInit) {
  let response: Response;
  try {
    response = await fetch(path, request);
  } catch (cause) {
    throw networkError(cause);
  }

  const text = response.status === 204 ? "" : await response.text();
  let payload: unknown = text;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    // Non-JSON body (e.g. a proxy's "413 Payload Too Large" page): keep the text; toApiError copes with it.
  }
  return { status: response.status, ok: response.ok, payload };
}

function codeOf(payload: unknown): unknown {
  return typeof payload === "object" && payload !== null && "code" in payload ? payload.code : undefined;
}
