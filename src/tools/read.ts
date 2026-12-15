import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { abortError, errorMessage, isAbortError } from "../errors.js";
import { OutsideRootError, resolveWithinRoot } from "./paths.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";

export const DEFAULT_READ_LIMIT = 2000;
export const MAX_READ_LIMIT = 5000;

const MAX_LINE_CHARS = 20_000;
const MAX_OUTPUT_BYTES = 512 * 1024;

interface ReadInput {
  path: string;
  offset: number;
  limit: number;
}

type ParseResult = { ok: true; value: ReadInput } | { ok: false; error: string };

/**
 * Read a UTF-8 text file inside the working directory. Lines are numbered and
 * paged with `offset`/`limit` so large files stay within a predictable budget.
 */
export class ReadTool implements Tool {
  readonly name = "read";
  readonly mutating = false;
  readonly description =
    "Read a UTF-8 text file from the working directory. Returns numbered lines. " +
    "Use offset and limit to page through large files.";
  readonly inputSchema = {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "File path, relative to the working directory or absolute inside it.",
      },
      offset: {
        type: "integer",
        description: "1-based line number to start reading from. Defaults to 1.",
        minimum: 1,
      },
      limit: {
        type: "integer",
        description: `Maximum number of lines to return. Defaults to ${DEFAULT_READ_LIMIT}; maximum ${MAX_READ_LIMIT}.`,
        minimum: 1,
        maximum: MAX_READ_LIMIT,
      },
    },
    required: ["path"],
    additionalProperties: false,
  };

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    if (context.signal?.aborted) throw abortError();

    const parsed = parseReadInput(input);
    if (!parsed.ok) return { content: parsed.error, isError: true };

    let filePath: string;
    try {
      filePath = await resolveWithinRoot(context.cwd, parsed.value.path);
    } catch (error) {
      if (error instanceof OutsideRootError) return { content: error.message, isError: true };
      return { content: formatFsError(error, parsed.value.path), isError: true };
    }

    try {
      const info = await stat(filePath);
      if (info.isDirectory()) {
        return { content: `Path is a directory: ${parsed.value.path}`, isError: true };
      }
      if (!info.isFile()) {
        return { content: `Not a regular file: ${parsed.value.path}`, isError: true };
      }
    } catch (error) {
      return { content: formatFsError(error, parsed.value.path), isError: true };
    }

    const stream = createReadStream(filePath, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
    const output: string[] = [];
    let lineNumber = 0;
    let totalLines = 0;
    let outputBytes = 0;
    let lineLimited = false;
    let byteLimited = false;

    try {
      for await (const rawLine of lines) {
        if (context.signal?.aborted) throw abortError();

        lineNumber += 1;
        totalLines = lineNumber;
        if (lineNumber < parsed.value.offset) continue;

        if (output.length >= parsed.value.limit) {
          lineLimited = true;
          break;
        }

        const line =
          rawLine.length > MAX_LINE_CHARS
            ? `${rawLine.slice(0, MAX_LINE_CHARS)} … [line truncated]`
            : rawLine;
        const rendered = `${String(lineNumber).padStart(6, " ")}\t${line}`;

        if (outputBytes + rendered.length > MAX_OUTPUT_BYTES) {
          byteLimited = true;
          break;
        }

        output.push(rendered);
        outputBytes += rendered.length + 1;
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      return { content: formatFsError(error, parsed.value.path), isError: true };
    } finally {
      lines.close();
      stream.destroy();
    }

    if (output.length === 0) {
      if (byteLimited) {
        return { content: "(no lines fit within the output limit; use a smaller limit)" };
      }
      if (!lineLimited && totalLines === 0) {
        return { content: "(empty file)" };
      }
      return {
        content: `(no lines: file has ${totalLines} line(s) and offset is ${parsed.value.offset})`,
      };
    }

    const notes: string[] = [];
    if (lineLimited) {
      notes.push(`[truncated after ${output.length} line(s); use offset to read more]`);
    }
    if (byteLimited) {
      notes.push(`[truncated at ${MAX_OUTPUT_BYTES} bytes; use offset to read more]`);
    }

    return { content: [...output, ...notes].join("\n") };
  }
}

function parseReadInput(input: unknown): ParseResult {
  if (!isRecord(input)) {
    return { ok: false, error: "read expects an object with a 'path' string." };
  }

  const path = input.path;
  if (typeof path !== "string" || path.trim().length === 0) {
    return { ok: false, error: "read requires a non-empty 'path' string." };
  }

  const offset = parseInteger(input.offset, "offset", 1, 1);
  if (typeof offset === "string") return { ok: false, error: offset };

  const limit = parseInteger(input.limit, "limit", DEFAULT_READ_LIMIT, 1, MAX_READ_LIMIT);
  if (typeof limit === "string") return { ok: false, error: limit };

  return { ok: true, value: { path: path.trim(), offset, limit } };
}

function parseInteger(
  value: unknown,
  name: string,
  fallback: number,
  minimum: number,
  maximum?: number,
): number | string {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    (maximum !== undefined && value > maximum)
  ) {
    return maximum === undefined
      ? `'${name}' must be an integer >= ${minimum}.`
      : `'${name}' must be an integer between ${minimum} and ${maximum}.`;
  }
  return value;
}

function formatFsError(error: unknown, requested: string): string {
  if (isNodeError(error)) {
    switch (error.code) {
      case "ENOENT":
        return `File not found: ${requested}`;
      case "EACCES":
      case "EPERM":
        return `Permission denied reading: ${requested}`;
      case "EISDIR":
        return `Path is a directory: ${requested}`;
      default:
        return `Cannot read ${requested}: ${errorMessage(error)}`;
    }
  }
  return errorMessage(error);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
