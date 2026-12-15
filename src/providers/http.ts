import { isAbortError, ProviderError } from "../errors.js";
import { parseSSE, type SseMessage } from "./sse.js";
import type { FetchLike } from "./types.js";

export interface SseHttpRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  provider: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}

export interface JsonHttpRequest {
  url: string;
  headers?: Record<string, string>;
  provider: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

function resolveFetch(fetchImpl: FetchLike | undefined): FetchLike {
  if (fetchImpl) return fetchImpl;
  return (input, init) => globalThis.fetch(input, init);
}

async function readErrorMessage(response: Response): Promise<string> {
  let text = "";
  try {
    text = (await response.text()).slice(0, 4000).trim();
  } catch {
    return response.statusText;
  }
  if (text.length === 0) return response.statusText;

  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string" && parsed.error.message.length > 0) {
      return parsed.error.message;
    }
  } catch {
    // Not JSON; use the raw text.
  }
  return text;
}

function hintForStatus(status: number): string {
  if (status === 401 || status === 403) {
    return " Authentication failed. Check that the API key is valid.";
  }
  if (status === 404) {
    return " Model or endpoint not found. Check the model name.";
  }
  if (status === 429) {
    return " Rate limit exceeded. Wait and retry.";
  }
  if (status >= 500) {
    return " The provider had a server error. Retry shortly.";
  }
  return "";
}

export async function toProviderHttpError(
  response: Response,
  provider: string,
): Promise<ProviderError> {
  const detail = await readErrorMessage(response);
  const status = response.status;
  const suffix = hintForStatus(status);
  const message =
    detail.length > 0
      ? `${provider} request failed (HTTP ${status}): ${detail}${suffix}`
      : `${provider} request failed (HTTP ${status})${suffix}`;
  return new ProviderError(message, {
    provider,
    status,
    code: `http_${status}`,
    retryable: status === 429 || status >= 500,
  });
}

/**
 * POST a JSON body and yield decoded server-sent events. Non-2xx responses are
 * converted into actionable `ProviderError`s before any events are yielded.
 */
export async function* postSse(request: SseHttpRequest): AsyncGenerator<SseMessage> {
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json", ...request.headers },
    body: JSON.stringify(request.body),
  };
  if (request.signal) init.signal = request.signal;

  let response: Response;
  try {
    response = await resolveFetch(request.fetchImpl)(request.url, init);
  } catch (error) {
    if (isAbortError(error) || request.signal?.aborted) throw error;
    throw new ProviderError(`Failed to reach ${request.provider}: ${errorText(error)}`, {
      provider: request.provider,
      code: "network_error",
      cause: error,
    });
  }

  if (!response.ok) throw await toProviderHttpError(response, request.provider);
  if (!response.body) {
    throw new ProviderError(`${request.provider} returned an empty response body`, {
      provider: request.provider,
      code: "empty_body",
    });
  }

  yield* parseSSE(response.body);
}

export async function fetchJson<T>(request: JsonHttpRequest): Promise<T> {
  const timeout = AbortSignal.timeout(request.timeoutMs ?? 30_000);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;

  const init: RequestInit = { method: "GET", signal };
  if (request.headers) init.headers = request.headers;

  let response: Response;
  try {
    response = await resolveFetch(request.fetchImpl)(request.url, init);
  } catch (error) {
    if (request.signal?.aborted) throw error;
    if (isAbortError(error)) {
      throw new ProviderError(`${request.provider} request timed out`, {
        provider: request.provider,
        code: "timeout",
        cause: error,
      });
    }
    throw new ProviderError(`Failed to reach ${request.provider}: ${errorText(error)}`, {
      provider: request.provider,
      code: "network_error",
      cause: error,
    });
  }

  if (!response.ok) throw await toProviderHttpError(response, request.provider);
  return (await response.json()) as T;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
