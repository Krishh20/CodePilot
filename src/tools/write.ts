import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { abortError } from "../errors.js";
import { formatFsError, isNodeError } from "./fs.js";
import { isRecord, requiredString, type Validation } from "./input.js";
import { OutsideRootError, resolveForWrite } from "./paths.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";

interface WriteInput {
  path: string;
  content: string;
}

/**
 * Write a complete UTF-8 file inside the working directory, creating parent
 * directories as needed. Existing files are replaced.
 */
export class WriteTool implements Tool {
  readonly name = "write";
  readonly mutating = true;
  readonly description =
    "Write a complete UTF-8 file inside the working directory, creating parent directories. " +
    "Replaces the file if it already exists. Requires approval.";
  readonly inputSchema = {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "File path, relative to the working directory or absolute inside it.",
      },
      content: { type: "string", description: "Complete file contents to write." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  };

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseWriteInput(input);
    if (!parsed.ok) return { content: parsed.error, isError: true };
    if (context.signal?.aborted) throw abortError();

    const requested = parsed.value.path;
    let filePath: string;
    try {
      filePath = await resolveForWrite(context.cwd, requested);
    } catch (error) {
      if (error instanceof OutsideRootError) return { content: error.message, isError: true };
      return { content: formatFsError(error, requested), isError: true };
    }

    let existed = false;
    try {
      const info = await stat(filePath);
      if (info.isDirectory()) {
        return { content: `Path is a directory: ${requested}`, isError: true };
      }
      if (!info.isFile()) {
        return { content: `Not a regular file: ${requested}`, isError: true };
      }
      existed = true;
    } catch (error) {
      if (!(isNodeError(error) && error.code === "ENOENT")) {
        return { content: formatFsError(error, requested), isError: true };
      }
    }

    try {
      await mkdir(dirname(filePath), { recursive: true });
      if (context.signal?.aborted) throw abortError();
      await writeFile(filePath, parsed.value.content, "utf8");
    } catch (error) {
      return { content: formatFsError(error, requested), isError: true };
    }

    const action = existed ? "Updated" : "Created";
    return {
      content: `${action} ${requested} (${Buffer.byteLength(parsed.value.content, "utf8")} bytes).`,
    };
  }
}

function parseWriteInput(input: unknown): Validation<WriteInput> {
  if (!isRecord(input)) {
    return { ok: false, error: "write expects an object with 'path' and 'content' strings." };
  }

  const path = requiredString(input.path, "path");
  if (!path.ok) return path;

  const content = requiredString(input.content, "content", {
    allowEmpty: true,
    trim: false,
  });
  if (!content.ok) return content;

  return { ok: true, value: { path: path.value, content: content.value } };
}
