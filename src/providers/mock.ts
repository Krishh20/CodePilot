import { abortError } from "../errors.js";
import { getTextContent, type StreamEvent } from "../types.js";
import type { CompletionOptions, MockTurn, Provider } from "./types.js";

/**
 * Deterministic provider used by tests and by `CODE_AI_PROVIDER=mock`.
 * Each call consumes the next scripted turn, then falls back to echoing the
 * last user message.
 */
export class MockProvider implements Provider {
  readonly id = "mock" as const;
  readonly label = "Mock";

  readonly requests: CompletionOptions[] = [];
  private index = 0;

  constructor(private readonly script: readonly MockTurn[] = []) {}

  async *stream(options: CompletionOptions): AsyncGenerator<StreamEvent, void, void> {
    this.requests.push(options);
    const turn = this.script[this.index];
    if (turn) this.index += 1;

    const events = turn?.events ?? defaultTurn(options);
    for (const event of events) {
      if (options.signal?.aborted) throw abortError();
      yield event;
    }
  }
}

export function createMockProvider(script: readonly MockTurn[] = []): MockProvider {
  return new MockProvider(script);
}

function defaultTurn(options: CompletionOptions): readonly StreamEvent[] {
  const lastUser = [...options.messages].reverse().find((message) => message.role === "user");
  const prompt = lastUser ? getTextContent(lastUser).trim() : "";
  const text = prompt.length > 0 ? `[mock] ${prompt}` : "[mock] No prompt provided.";

  return [
    { type: "text_delta", text: `${text}\n` },
    {
      type: "usage",
      usage: {
        inputTokens: Math.max(1, Math.ceil(prompt.length / 4)),
        outputTokens: Math.max(1, Math.ceil(text.length / 4)),
      },
    },
    { type: "finish", reason: "stop" },
  ];
}
