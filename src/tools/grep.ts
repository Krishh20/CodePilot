import type { Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import { abortError, isAbortError } from "../errors.js";
import { formatFsError } from "./fs.js";
import { matchesGlob } from "./glob.js";
import {
  isRecord,
  optionalBoolean,
  optionalInteger,
  optionalString,
  requiredString,
  type Validation,
} from "./input.js";
import { OutsideRootError, resolveWithinRoot } from "./paths.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import { walkTree } from "./walk.js";

export const DEFAULT_GREP_LIMIT = 200;
export const MAX_GREP_LIMIT = 5000;

const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_LINE_CHARS = 500;

interface GrepInput {
  pattern: string;
  path: string;
  include: string;
  ignoreCase: boolean;
  includeHidden: boolean;
  maxResults: number;
}

/**
 * Search text files for a regular expression. Output uses
 * `path:line: text`, skips binary files, and caps file size, line length, and
 * total matches so results stay within a predictable budget.
 */
export class GrepTool implements Tool {
  readonly name = "grep";
  readonly mutating = false;
  readonly description =
    "Search files inside the working directory with a JavaScript regular expression. " +
    "Returns path:line: text matches. Skips binary files, files over 2 MiB, hidden " +
    "entries, and symlinks by default; use include to filter file paths.";
  readonly inputSchema = {
    type: "object",
    properties: {
      pattern: { type: "string", description: "JavaScript regular expression to search for." },
      path: {
        type: "string",
        description:
          "File or directory to search, relative to the working directory. Defaults to '.'.",
      },
      include: {
        type: "string",
        description: "Glob filter for file paths. Defaults to '*' (all files).",
      },
      ignoreCase: { type: "boolean", description: "Case-insensitive matching. Defaults to false." },
      includeHidden: {
        type: "boolean",
        description:
          "Include dotfiles and dot-directories when searching a directory. Defaults to false.",
      },
      maxResults: {
        type: "integer",
        description: `Maximum matches. Defaults to ${DEFAULT_GREP_LIMIT}; maximum ${MAX_GREP_LIMIT}.`,
        minimum: 1,
        maximum: MAX_GREP_LIMIT,
      },
    },
    required: ["pattern"],
    additionalProperties: false,
  };

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseGrepInput(input);
    if (!parsed.ok) return { content: parsed.error, isError: true };
    if (context.signal?.aborted) throw abortError();

    let regex: RegExp;
    try {
      regex = new RegExp(parsed.value.pattern, parsed.value.ignoreCase ? "iu" : "u");
    } catch (error) {
      return {
        content: `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }

    const requested = parsed.value.path;
    let target: string;
    try {
      target = await resolveWithinRoot(context.cwd, requested);
    } catch (error) {
      if (error instanceof OutsideRootError) return { content: error.message, isError: true };
      return { content: formatFsError(error, requested), isError: true };
    }

    let targetInfo: Stats;
    try {
      targetInfo = await stat(target);
    } catch (error) {
      return { content: formatFsError(error, requested), isError: true };
    }

    const displayRoot = await realpath(resolve(context.cwd)).catch(() => resolve(context.cwd));
    const displayPath = (absolute: string): string => {
      const value = relative(displayRoot, absolute).replaceAll("\\", "/");
      return value.length > 0 ? value : basename(absolute);
    };

    const matches: string[] = [];
    let truncated = false;

    const searchFile = async (file: string, strict: boolean): Promise<boolean> => {
      const shown = displayPath(file);
      if (!matchesGlob(shown, parsed.value.include)) return true;

      try {
        const info = await stat(file);
        if (!info.isFile() || info.size > MAX_GREP_FILE_BYTES) return true;
      } catch (error) {
        if (strict) throw error;
        return true;
      }

      let content: string;
      try {
        content = await readFile(file, "utf8");
      } catch (error) {
        if (strict) throw error;
        return true;
      }

      if (content.includes("\0")) return true;

      const lines = content.split(/\r?\n/u);
      for (let index = 0; index < lines.length; index += 1) {
        if (context.signal?.aborted) throw abortError();
        const line = lines[index] as string;
        if (!regex.test(line)) continue;

        if (matches.length >= parsed.value.maxResults) {
          truncated = true;
          return false;
        }

        const text =
          line.length > MAX_GREP_LINE_CHARS
            ? `${line.slice(0, MAX_GREP_LINE_CHARS)} … [line truncated]`
            : line;
        matches.push(`${shown}:${index + 1}: ${text}`);
      }

      return true;
    };

    try {
      if (targetInfo.isFile()) {
        await searchFile(target, true);
      } else if (targetInfo.isDirectory()) {
        for await (const entry of walkTree(target, {
          includeHidden: parsed.value.includeHidden,
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        })) {
          if (entry.isDirectory) continue;
          if (!(await searchFile(entry.absolute, false))) break;
        }
      } else {
        return { content: `Not a file or directory: ${requested}`, isError: true };
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      return { content: formatFsError(error, requested), isError: true };
    }

    if (matches.length === 0) return { content: "(no matches)" };

    const lines = [...matches];
    if (truncated) lines.push(`[truncated at ${parsed.value.maxResults} match(es)]`);
    return { content: lines.join("\n") };
  }
}

function parseGrepInput(input: unknown): Validation<GrepInput> {
  if (!isRecord(input)) {
    return { ok: false, error: "grep expects an object with a 'pattern' string." };
  }

  const pattern = requiredString(input.pattern, "pattern", { trim: false });
  if (!pattern.ok) return pattern;

  const path = optionalString(input.path, "path", ".");
  if (!path.ok) return path;

  const include = optionalString(input.include, "include", "*", { trim: false });
  if (!include.ok) return include;

  const ignoreCase = optionalBoolean(input.ignoreCase, "ignoreCase", false);
  if (!ignoreCase.ok) return ignoreCase;

  const includeHidden = optionalBoolean(input.includeHidden, "includeHidden", false);
  if (!includeHidden.ok) return includeHidden;

  const maxResults = optionalInteger(
    input.maxResults,
    "maxResults",
    DEFAULT_GREP_LIMIT,
    1,
    MAX_GREP_LIMIT,
  );
  if (!maxResults.ok) return maxResults;

  return {
    ok: true,
    value: {
      pattern: pattern.value,
      path: path.value,
      include: include.value,
      ignoreCase: ignoreCase.value,
      includeHidden: includeHidden.value,
      maxResults: maxResults.value,
    },
  };
}
