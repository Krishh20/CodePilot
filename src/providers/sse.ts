export interface SseMessage {
  event?: string;
  data: string;
  id?: string;
}

type Chunk = Uint8Array | string;

/**
 * Incremental server-sent events parser.
 *
 * Handles arbitrary chunk boundaries (including split UTF-8 sequences and
 * CRLF pairs), comments, multi-line `data:` fields, and a missing trailing
 * blank line at end of stream.
 */
export async function* parseSSE(source: AsyncIterable<Chunk>): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  let eventName: string | undefined;
  let eventId: string | undefined;

  function dispatch(): SseMessage | undefined {
    if (dataLines.length === 0) {
      dataLines = [];
      eventName = undefined;
      eventId = undefined;
      return undefined;
    }
    const message: SseMessage = { data: dataLines.join("\n") };
    if (eventName !== undefined) message.event = eventName;
    if (eventId !== undefined) message.id = eventId;
    dataLines = [];
    eventName = undefined;
    eventId = undefined;
    return message;
  }

  function processLine(rawLine: string): SseMessage | undefined {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") return dispatch();
    if (line.startsWith(":")) return undefined;

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    switch (field) {
      case "data":
        dataLines.push(value);
        break;
      case "event":
        eventName = value;
        break;
      case "id":
        eventId = value;
        break;
      default:
        break;
    }
    return undefined;
  }

  for await (const chunk of source) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });

    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const message = processLine(line);
      if (message) yield message;
      newline = buffer.indexOf("\n");
    }
  }

  buffer += decoder.decode();
  if (buffer.length > 0) {
    const message = processLine(buffer);
    if (message) yield message;
  }

  const pending = dispatch();
  if (pending) yield pending;
}
