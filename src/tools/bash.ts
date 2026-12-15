import { type ChildProcess, type SpawnOptions, type StdioOptions, spawn } from "node:child_process";
import { abortError, errorMessage, isAbortError } from "../errors.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";

export const DEFAULT_BASH_TIMEOUT_MS = 120_000;
export const MAX_BASH_TIMEOUT_MS = 600_000;
export const DEFAULT_BASH_OUTPUT_BYTES = 512 * 1024;

export interface BashToolOptions {
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  maxOutputBytes?: number;
}

interface BashInput {
  command: string;
  timeoutMs: number;
}

type ParseResult = { ok: true; value: BashInput } | { ok: false; error: string };

/**
 * Run a shell command in the working directory. The approval gate is the
 * security boundary: this tool cannot be sandboxed at the OS level.
 */
export class BashTool implements Tool {
  readonly name = "bash";
  readonly mutating = true;
  readonly description =
    "Run a shell command in the working directory and return stdout, stderr, and the exit code. " +
    "Use it for builds, tests, and git commands. Mutating commands require approval.";
  readonly inputSchema = {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to run." },
      timeoutMs: {
        type: "integer",
        description: `Timeout in milliseconds. Defaults to ${DEFAULT_BASH_TIMEOUT_MS}; maximum ${MAX_BASH_TIMEOUT_MS}.`,
        minimum: 1,
        maximum: MAX_BASH_TIMEOUT_MS,
      },
    },
    required: ["command"],
    additionalProperties: false,
  };

  private readonly defaultTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(options: BashToolOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS;
    this.maxTimeoutMs = options.maxTimeoutMs ?? MAX_BASH_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_BASH_OUTPUT_BYTES;

    if (!Number.isInteger(this.defaultTimeoutMs) || this.defaultTimeoutMs < 1) {
      throw new Error("defaultTimeoutMs must be a positive integer");
    }
    if (!Number.isInteger(this.maxTimeoutMs) || this.maxTimeoutMs < this.defaultTimeoutMs) {
      throw new Error("maxTimeoutMs must be an integer >= defaultTimeoutMs");
    }
    if (!Number.isInteger(this.maxOutputBytes) || this.maxOutputBytes < 1) {
      throw new Error("maxOutputBytes must be a positive integer");
    }
  }

  async execute(input: unknown, context: ToolContext): Promise<ToolResult> {
    const parsed = parseBashInput(input, this.defaultTimeoutMs, this.maxTimeoutMs);
    if (!parsed.ok) return { content: parsed.error, isError: true };
    if (context.signal?.aborted) throw abortError();

    try {
      return await runCommand(
        parsed.value.command,
        parsed.value.timeoutMs,
        context,
        this.maxOutputBytes,
      );
    } catch (error) {
      if (isAbortError(error)) throw error;
      return { content: `Failed to run command: ${errorMessage(error)}`, isError: true };
    }
  }
}

function runCommand(
  command: string,
  timeoutMs: number,
  context: ToolContext,
  maxOutputBytes: number,
): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const spawnOptions: SpawnOptions = {
      cwd: context.cwd,
      shell: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"] as StdioOptions,
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
    };

    const child: ChildProcess = spawn(command, spawnOptions);

    const clearTimers = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
    };

    const settle = (result: ToolResult): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(result);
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

      const remaining = maxOutputBytes - bytes;
      if (remaining <= 0) {
        if (!truncated) {
          truncated = true;
          terminate();
        }
        return;
      }

      if (chunk.length > remaining) {
        target.push(chunk.subarray(0, remaining));
        bytes = maxOutputBytes;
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
      fail(error);
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      settle(
        formatResult(
          stdoutChunks,
          stderrChunks,
          code,
          signal,
          timedOut,
          truncated,
          timeoutMs,
          maxOutputBytes,
        ),
      );
    });

    timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref();
  });
}

function formatResult(
  stdoutChunks: readonly Buffer[],
  stderrChunks: readonly Buffer[],
  code: number | null,
  signal: NodeJS.Signals | null,
  timedOut: boolean,
  truncated: boolean,
  timeoutMs: number,
  maxOutputBytes: number,
): ToolResult {
  const stdout = decode(stdoutChunks);
  const stderr = decode(stderrChunks);
  const parts: string[] = [];

  if (stdout.length > 0) parts.push(`stdout:\n${stdout}`);
  if (stderr.length > 0) parts.push(`stderr:\n${stderr}`);

  if (parts.length === 0 && !timedOut && !truncated && signal === null && code === 0) {
    parts.push("(no output)");
  }

  if (timedOut) {
    parts.push(`[command timed out after ${timeoutMs} ms]`);
  } else if (signal !== null) {
    parts.push(`[terminated by ${signal}]`);
  } else if (code !== 0) {
    parts.push(code === null ? "[exit code: unknown]" : `[exit code: ${code}]`);
  }

  if (truncated) {
    parts.push(`[output truncated at ${maxOutputBytes} bytes]`);
  }

  const isError = timedOut || truncated || signal !== null || code !== 0;

  return isError ? { content: parts.join("\n"), isError: true } : { content: parts.join("\n") };
}

function decode(chunks: readonly Buffer[]): string {
  return Buffer.concat(chunks).toString("utf8").replace(/\r\n/g, "\n").trimEnd();
}

function parseBashInput(
  input: unknown,
  defaultTimeoutMs: number,
  maxTimeoutMs: number,
): ParseResult {
  if (!isRecord(input)) {
    return { ok: false, error: "bash expects an object with a 'command' string." };
  }

  const command = input.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    return { ok: false, error: "bash requires a non-empty 'command' string." };
  }

  const timeout = input.timeoutMs;
  if (timeout === undefined) {
    return { ok: true, value: { command, timeoutMs: defaultTimeoutMs } };
  }

  if (
    typeof timeout !== "number" ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > maxTimeoutMs
  ) {
    return {
      ok: false,
      error: `'timeoutMs' must be an integer between 1 and ${maxTimeoutMs}.`,
    };
  }

  return { ok: true, value: { command, timeoutMs: timeout } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
