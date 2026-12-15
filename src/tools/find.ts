import { stat } from "node:fs/promises";
import { abortError, isAbortError } from "../errors.js";
import { formatFsError } from "./fs.js";
import { matchesGlob } from "./glob.js";
import {
  isRecord,
  optionalBoolean,
  optionalEnum,
  optionalInteger,
  optionalString,
  type Validation,
} from "./input.js";
import { OutsideRootError, resolveWithinRoot } from "./paths.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import { walkTree } from "./walk.js";

export const DEFAULT_FIND_LIMIT = 200;
export const MAX_FIND_LIMIT = 5000;

type FindType = "file" | "directory" | "all";

interface FindInput {
  path: string;
  pattern: string;
  type: FindType;
  includeHidden: boolean;
  maxResults: number;
}

/**
 * Find files or directories by name/path glob inside the working directory.
 * Symlinks are not followed, and hidden entries are skipped by default.
 */
export class FindTool implements Tool {
  readonly name = "find";
  readonly mutating = false;
  readonly description =
    "Find files or directories inside the working directory using a glob. " +
    "'*' and '?' stay within a path segment and '**' spans segments; patterns without " +
    "a slash match names at any depth. Hidden entries and symlinks are skipped by default.";
  readonly inputSchema = {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Directory to search, relative to the working directory. Defaults to '.'.",
      },
      pattern: {
        type: "string",
        description:
          "Glob matched against the path relative to the search directory. Defaults to '*'.",
      },
      type: {
        type: "string",
        description: "Result type to include.",
        enum: ["file", "directory", "all"],
      },
      includeHidden: {
        type: "boolean",
        description: "Include dotfiles and dot-directories. Defaults to false.",
      },
      maxResults: {
        type: "integer",
        description: `Maximum results. Defaults to ${DEFAULT_FIND_LIMIT}; maximum ${MAX_FIND_LIMIT}.`,
        minimum: 1,
        maximum: MAX_FIND_LIMIT,
      },
    },
    additionalProperties: false,
  };

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseFindInput(input);
    if (!parsed.ok) return { content: parsed.error, isError: true };
    if (context.signal?.aborted) throw abortError();

    const requested = parsed.value.path;
    let root: string;
    try {
      root = await resolveWithinRoot(context.cwd, requested);
    } catch (error) {
      if (error instanceof OutsideRootError) return { content: error.message, isError: true };
      return { content: formatFsError(error, requested), isError: true };
    }

    try {
      const info = await stat(root);
      if (!info.isDirectory()) {
        return { content: `Not a directory: ${requested}`, isError: true };
      }
    } catch (error) {
      return { content: formatFsError(error, requested), isError: true };
    }

    const matches: string[] = [];
    let truncated = false;

    try {
      for await (const entry of walkTree(root, {
        includeHidden: parsed.value.includeHidden,
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
      })) {
        if (!matchesGlob(entry.relative, parsed.value.pattern)) continue;
        if (parsed.value.type === "file" && entry.isDirectory) continue;
        if (parsed.value.type === "directory" && !entry.isDirectory) continue;

        if (matches.length >= parsed.value.maxResults) {
          truncated = true;
          break;
        }
        matches.push(entry.isDirectory ? `${entry.relative}/` : entry.relative);
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      return { content: formatFsError(error, requested), isError: true };
    }

    if (matches.length === 0) return { content: "(no matches)" };

    matches.sort(comparePaths);
    const lines = [...matches];
    if (truncated) {
      lines.push(`[truncated at ${parsed.value.maxResults} result(s)]`);
    }
    return { content: lines.join("\n") };
  }
}

function parseFindInput(input: unknown): Validation<FindInput> {
  if (!isRecord(input)) {
    return { ok: false, error: "find expects an object with optional search options." };
  }

  const path = optionalString(input.path, "path", ".");
  if (!path.ok) return path;

  const pattern = optionalString(input.pattern, "pattern", "*", { trim: false });
  if (!pattern.ok) return pattern;

  const type = optionalEnum(input.type, "type", ["file", "directory", "all"] as const, "file");
  if (!type.ok) return type;

  const includeHidden = optionalBoolean(input.includeHidden, "includeHidden", false);
  if (!includeHidden.ok) return includeHidden;

  const maxResults = optionalInteger(
    input.maxResults,
    "maxResults",
    DEFAULT_FIND_LIMIT,
    1,
    MAX_FIND_LIMIT,
  );
  if (!maxResults.ok) return maxResults;

  return {
    ok: true,
    value: {
      path: path.value,
      pattern: pattern.value,
      type: type.value,
      includeHidden: includeHidden.value,
      maxResults: maxResults.value,
    },
  };
}

function comparePaths(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
