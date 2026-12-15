import { type ChildProcess, type StdioOptions, spawn } from "node:child_process";
import { relative, resolve } from "node:path";
import { abortError, CodeAiError, isAbortError } from "../errors.js";
import {
  isRecord,
  optionalBoolean,
  optionalInteger,
  optionalString,
  type Validation,
} from "./input.js";
import { isWithinRoot } from "./paths.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";

export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const DEFAULT_GIT_OUTPUT_BYTES = 512 * 1024;

interface GitRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

/**
 * Read-only Git status. The command runs with no shell, pager, prompts, or
 * optional locks, and output is capped like every other tool.
 */
export class GitStatusTool implements Tool {
  readonly name = "git_status";
  readonly mutating = false;
  readonly description =
    "Show the Git branch and working-tree status (short format) for the working directory.";
  readonly inputSchema = {
    type: "object",
    properties: {},
    additionalProperties: false,
  };

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseNoInput(input, "git_status");
    if (!parsed.ok) return { content: parsed.error, isError: true };
    if (context.signal?.aborted) throw abortError();

    try {
      const result = await runGit(["status", "--short", "--branch"], context);
      return formatGitResult("status", result, "(clean working tree)");
    } catch (error) {
      return gitFailure(error);
    }
  }
}

/** Read-only Git log in one-line format. */
export class GitLogTool implements Tool {
  readonly name = "git_log";
  readonly mutating = false;
  readonly description = "Show recent Git commits in one-line format. Defaults to 10 commits.";
  readonly inputSchema = {
    type: "object",
    properties: {
      count: {
        type: "integer",
        description: "Number of commits to show. Defaults to 10; maximum 100.",
        minimum: 1,
        maximum: 100,
      },
    },
    additionalProperties: false,
  };

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseLogInput(input);
    if (!parsed.ok) return { content: parsed.error, isError: true };
    if (context.signal?.aborted) throw abortError();

    try {
      const result = await runGit(
        ["log", "--oneline", "--decorate=short", "--no-color", "-n", String(parsed.value.count)],
        context,
      );
      if (result.code !== 0 && /does not have any commits yet/iu.test(result.stderr)) {
        return { content: "(no commits)" };
      }
      return formatGitResult("log", result, "(no commits)");
    } catch (error) {
      return gitFailure(error);
    }
  }
}

/** Read-only Git diff, optionally staged and/or limited to one path. */
export class GitDiffTool implements Tool {
  readonly name = "git_diff";
  readonly mutating = false;
  readonly description =
    "Show unstaged changes in the Git working tree, or staged changes with staged: true. " +
    "Optionally limit the diff to one path.";
  readonly inputSchema = {
    type: "object",
    properties: {
      staged: { type: "boolean", description: "Show staged changes (git diff --cached)." },
      path: {
        type: "string",
        description: "Optional file or directory path inside the working directory.",
      },
    },
    additionalProperties: false,
  };

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseDiffInput(input);
    if (!parsed.ok) return { content: parsed.error, isError: true };
    if (context.signal?.aborted) throw abortError();

    const path = validateGitPath(context.cwd, parsed.value.path);
    if (!path.ok) return { content: path.error, isError: true };

    const args = ["diff", "--no-color"];
    if (parsed.value.staged) args.push("--cached");
    if (path.value !== undefined) args.push("--", path.value);

    try {
      const result = await runGit(args, context);
      return formatGitResult("diff", result, "(no changes)");
    } catch (error) {
      return gitFailure(error);
    }
  }
}

function runGit(args: readonly string[], context: ToolContext): Promise<GitRunResult> {
  return new Promise((resolvePromise, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const child: ChildProcess = spawn("git", ["--no-pager", "-c", "color.ui=false", ...args], {
      cwd: context.cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"] as StdioOptions,
      env: {
        ...process.env,
        GIT_PAGER: "cat",
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
      },
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
    });

    const clearTimers = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
    };

    const settle = (result: GitRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolvePromise(result);
    };

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(error);
    };

    const terminate = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;

      if (process.platform === "win32" && child.pid !== undefined) {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => {
          child.kill();
        });
        return;
      }

      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 1000);
      killTimer.unref();
    };

    const capture = (target: Buffer[], chunk: Buffer): void => {
      if (settled) return;

      const remaining = DEFAULT_GIT_OUTPUT_BYTES - bytes;
      if (remaining <= 0) {
        if (!truncated) {
          truncated = true;
          terminate();
        }
        return;
      }

      if (chunk.length > remaining) {
        target.push(chunk.subarray(0, remaining));
        bytes = DEFAULT_GIT_OUTPUT_BYTES;
        truncated = true;
        terminate();
        return;
      }

      target.push(chunk);
      bytes += chunk.length;
    };

    child.stdout?.on("data", (chunk: Buffer) => capture(stdoutChunks, chunk));
    child.stderr?.on("data", (chunk: Buffer) => capture(stderrChunks, chunk));

    child.on("error", (error: Error) => {
      if (isAbortError(error)) {
        fail(error);
        return;
      }
      if ("code" in error && error.code === "ENOENT") {
        fail(new CodeAiError("Git is not installed or not on PATH.", { code: "git_missing" }));
        return;
      }
      fail(error);
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      settle({
        code,
        signal,
        stdout: decode(stdoutChunks),
        stderr: decode(stderrChunks),
        timedOut,
        truncated,
      });
    });

    timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, DEFAULT_GIT_TIMEOUT_MS);
    timer.unref();
  });
}

function formatGitResult(command: string, result: GitRunResult, emptyText: string): ToolResult {
  if (result.timedOut) {
    return {
      content: `[git ${command} timed out after ${DEFAULT_GIT_TIMEOUT_MS} ms]`,
      isError: true,
    };
  }

  const parts: string[] = [];
  if (result.stdout.length > 0) parts.push(result.stdout);
  if (result.stderr.length > 0) parts.push(result.stderr);

  if (result.truncated) {
    parts.push(`[output truncated at ${DEFAULT_GIT_OUTPUT_BYTES} bytes]`);
  }

  if (!result.truncated && result.signal !== null) {
    return { content: `[git ${command} terminated by ${result.signal}]`, isError: true };
  }

  if (!result.truncated && result.code !== 0) {
    const detail = parts.length > 0 ? parts.join("\n") : "(no output)";
    return {
      content: `git ${command} failed (exit code ${result.code ?? "unknown"}):\n${detail}`,
      isError: true,
    };
  }

  if (parts.length === 0) return { content: emptyText };
  return { content: parts.join("\n") };
}

function gitFailure(error: unknown): ToolResult {
  if (isAbortError(error)) throw error;
  return {
    content:
      error instanceof Error ? `git failed: ${error.message}` : `git failed: ${String(error)}`,
    isError: true,
  };
}

function decode(chunks: readonly Buffer[]): string {
  return Buffer.concat(chunks).toString("utf8").replace(/\r\n/gu, "\n").trimEnd();
}

function parseNoInput(input: unknown, toolName: string): Validation<Record<string, never>> {
  if (input === undefined || input === null) return { ok: true, value: {} };
  if (!isRecord(input)) {
    return { ok: false, error: `${toolName} expects an object with no arguments.` };
  }
  return { ok: true, value: {} };
}

function parseLogInput(input: unknown): Validation<{ count: number }> {
  if (!isRecord(input)) {
    return { ok: false, error: "git_log expects an object with an optional 'count' integer." };
  }
  const count = optionalInteger(input.count, "count", 10, 1, 100);
  if (!count.ok) return count;
  return { ok: true, value: { count: count.value } };
}

function parseDiffInput(input: unknown): Validation<{ staged: boolean; path?: string }> {
  if (!isRecord(input)) {
    return { ok: false, error: "git_diff expects an object with optional 'staged' and 'path'." };
  }

  const staged = optionalBoolean(input.staged, "staged", false);
  if (!staged.ok) return staged;

  const path = optionalString(input.path, "path", "");
  if (!path.ok) return path;

  return {
    ok: true,
    value: { staged: staged.value, ...(path.value.length > 0 ? { path: path.value } : {}) },
  };
}

function validateGitPath(
  cwd: string,
  requested: string | undefined,
): Validation<string | undefined> {
  if (requested === undefined) return { ok: true, value: undefined };

  const resolved = resolve(cwd, requested);
  if (!isWithinRoot(cwd, resolved)) {
    return { ok: false, error: `Path '${requested}' is outside the working directory.` };
  }

  const value = relative(resolve(cwd), resolved).replaceAll("\\", "/");
  return { ok: true, value: value.length > 0 ? value : "." };
}
