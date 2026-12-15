import type { FetchLike } from "../src/providers/types.js";

export function sseResponse(chunks: readonly string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export interface CapturedRequest {
  url: string;
  init: RequestInit;
  body: unknown;
}

export interface CapturingFetch {
  fetchImpl: FetchLike;
  requests: CapturedRequest[];
}

/** Capture requests and return the given response (or a fresh one per call). */
export function captureFetch(response: Response | (() => Response)): CapturingFetch {
  const requests: CapturedRequest[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const bodyText = typeof init?.body === "string" ? init.body : "";
    requests.push({
      url: String(input),
      init: init ?? {},
      body: bodyText.length > 0 ? JSON.parse(bodyText) : undefined,
    });
    return typeof response === "function" ? response() : response;
  };
  return { fetchImpl, requests };
}
