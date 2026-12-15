import { readdir, stat } from "node:fs/promises";
import { abortError } from "../errors.js";
import { formatFsError } from "./fs.js";
import { isRecord, optionalString, type Validation } from "./input.js";
import { OutsideRootError, resolveWithinRoot } from "./paths.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";

interface LsInput {
  path: string;
}

interface Entry {
  name: string;
  kind: "directory" | "file" | "symlink" | "other";
}

/**
 * List one directory inside the working directory. Hidden entries are included
 * so agents can see dotfiles such as `.gitignore`.
 */
export class LsTool implements Tool {
  readonly name = "ls";
  readonly mutating = false;
  readonly description =
    "List one directory inside the working directory. Returns entries prefixed with " +
    "d (directory), f (file), l (symlink), or ? (other). Hidden entries are included.";
  readonly inputSchema = {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Directory path relative to the working directory. Defaults to '.'.",
      },
    },
    additionalProperties: false,
  };

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseLsInput(input);
    if (!parsed.ok) return { content: parsed.error, isError: true };
    if (context.signal?.aborted) throw abortError();

    const requested = parsed.value.path;
    let directory: string;
    try {
      directory = await resolveWithinRoot(context.cwd, requested);
    } catch (error) {
      if (error instanceof OutsideRootError) return { content: error.message, isError: true };
      return { content: formatFsError(error, requested), isError: true };
    }

    try {
      const info = await stat(directory);
      if (!info.isDirectory()) {
        return { content: `Not a directory: ${requested}`, isError: true };
      }
    } catch (error) {
      return { content: formatFsError(error, requested), isError: true };
    }

    let entries: Entry[];
    try {
      const dirents = await readdir(directory, { withFileTypes: true });
      entries = dirents.map((entry) => ({
        name: entry.name,
        kind: entry.isDirectory()
          ? "directory"
          : entry.isFile()
            ? "file"
            : entry.isSymbolicLink()
              ? "symlink"
              : "other",
      }));
    } catch (error) {
      return { content: formatFsError(error, requested), isError: true };
    }

    if (entries.length === 0) return { content: "(empty directory)" };

    entries.sort(compareEntries);
    const lines = entries.map((entry) => {
      switch (entry.kind) {
        case "directory":
          return `d ${entry.name}/`;
        case "file":
          return `f ${entry.name}`;
        case "symlink":
          return `l ${entry.name}`;
        default:
          return `? ${entry.name}`;
      }
    });

    return { content: lines.join("\n") };
  }
}

function parseLsInput(input: unknown): Validation<LsInput> {
  if (!isRecord(input)) {
    return { ok: false, error: "ls expects an object with an optional 'path' string." };
  }

  const path = optionalString(input.path, "path", ".");
  if (!path.ok) return path;

  return { ok: true, value: { path: path.value } };
}

function compareEntries(a: Entry, b: Entry): number {
  const aDirectory = a.kind === "directory";
  const bDirectory = b.kind === "directory";
  if (aDirectory !== bDirectory) return aDirectory ? -1 : 1;
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}
