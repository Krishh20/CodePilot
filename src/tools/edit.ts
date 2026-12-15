import { readFile, stat, writeFile } from "node:fs/promises";
import { abortError } from "../errors.js";
import { formatFsError } from "./fs.js";
import { isRecord, optionalBoolean, requiredString, type Validation } from "./input.js";
import { OutsideRootError, resolveWithinRoot } from "./paths.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";

interface EditInput {
  path: string;
  oldText: string;
  newText: string;
  replaceAll: boolean;
}

/**
 * Replace exact text in an existing UTF-8 file. Ambiguous replacements are
 * rejected unless `replaceAll` is set, so edits stay predictable.
 */
export class EditTool implements Tool {
  readonly name = "edit";
  readonly mutating = true;
  readonly description =
    "Replace exact text in an existing UTF-8 file inside the working directory. " +
    "Requires a unique match unless replaceAll is true. Requires approval.";
  readonly inputSchema = {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "File path, relative to the working directory or absolute inside it.",
      },
      oldText: { type: "string", description: "Exact text to replace." },
      newText: { type: "string", description: "Replacement text. Use an empty string to delete." },
      replaceAll: {
        type: "boolean",
        description: "Replace every occurrence. Defaults to false and requires a unique match.",
      },
    },
    required: ["path", "oldText", "newText"],
    additionalProperties: false,
  };

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseEditInput(input);
    if (!parsed.ok) return { content: parsed.error, isError: true };
    if (context.signal?.aborted) throw abortError();

    const requested = parsed.value.path;
    let filePath: string;
    try {
      filePath = await resolveWithinRoot(context.cwd, requested);
    } catch (error) {
      if (error instanceof OutsideRootError) return { content: error.message, isError: true };
      return { content: formatFsError(error, requested), isError: true };
    }

    try {
      const info = await stat(filePath);
      if (info.isDirectory()) {
        return { content: `Path is a directory: ${requested}`, isError: true };
      }
      if (!info.isFile()) {
        return { content: `Not a regular file: ${requested}`, isError: true };
      }
    } catch (error) {
      return { content: formatFsError(error, requested), isError: true };
    }

    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch (error) {
      return { content: formatFsError(error, requested), isError: true };
    }

    const count = countOccurrences(content, parsed.value.oldText);
    if (count === 0) {
      return { content: `Text was not found in ${requested}.`, isError: true };
    }
    if (count > 1 && !parsed.value.replaceAll) {
      return {
        content:
          `Text appears ${count} times in ${requested}. ` +
          "Provide more surrounding context or set replaceAll: true.",
        isError: true,
      };
    }
    if (parsed.value.oldText === parsed.value.newText) {
      return { content: `No change: ${requested} already contains the requested text.` };
    }

    const updated = parsed.value.replaceAll
      ? content.split(parsed.value.oldText).join(parsed.value.newText)
      : content.replace(parsed.value.oldText, parsed.value.newText);

    try {
      if (context.signal?.aborted) throw abortError();
      await writeFile(filePath, updated, "utf8");
    } catch (error) {
      return { content: formatFsError(error, requested), isError: true };
    }

    return { content: `Replaced ${count} occurrence(s) in ${requested}.` };
  }
}

function parseEditInput(input: unknown): Validation<EditInput> {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: "edit expects an object with 'path', 'oldText', and 'newText' strings.",
    };
  }

  const path = requiredString(input.path, "path");
  if (!path.ok) return path;

  const oldText = requiredString(input.oldText, "oldText", { trim: false });
  if (!oldText.ok) return oldText;

  const newText = requiredString(input.newText, "newText", {
    allowEmpty: true,
    trim: false,
  });
  if (!newText.ok) return newText;

  const replaceAll = optionalBoolean(input.replaceAll, "replaceAll", false);
  if (!replaceAll.ok) return replaceAll;

  return {
    ok: true,
    value: {
      path: path.value,
      oldText: oldText.value,
      newText: newText.value,
      replaceAll: replaceAll.value,
    },
  };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) return count;
    count += 1;
    index = found + needle.length;
  }
}
