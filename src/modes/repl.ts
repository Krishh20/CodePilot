import { createInterface } from "node:readline/promises";
import type { SessionPermissionManager } from "../permissions/index.js";
import type {
  PermissionPromptDecision,
  PermissionPrompter,
  PermissionRequest,
} from "../permissions/types.js";
import type { AgentRuntime } from "../runtime.js";
import { sanitizeMessages } from "../session/index.js";
import type { Message } from "../types.js";
import { isSlashCommand, runSlashCommand, type SlashCommandHost } from "./commands.js";
import { runPrint } from "./print.js";

export interface ReplIO {
  /** Show a prompt and read one line. Undefined means end of input. */
  read(prompt: string): Promise<string | undefined>;
  /** Normal output (replies, banners, command results). */
  write(text: string): void;
  /** Diagnostics and errors. */
  error(text: string): void;
  /** Release terminal resources, when the implementation owns any. */
  close?(): void;
  /** Called when the terminal reports Ctrl+C. Returns an unsubscribe function. */
  onInterrupt?(handler: () => void): () => void;
  /** Make pending reads abort when the current turn is cancelled. */
  setSignal?(signal: AbortSignal | undefined): void;
  /** Cancel a pending read so an idle Ctrl+C can leave the loop. */
  cancelRead?(): void;
}

export interface ReplOptions {
  runtime: AgentRuntime;
  permissions: SessionPermissionManager;
  io: ReplIO;
  /** External cancellation, normally SIGINT from the CLI entry point. */
  signal?: AbortSignal;
}

/**
 * Console-backed REPL IO. A single readline interface is reused for the main
 * prompt and permission questions so input ordering stays deterministic.
 */
export function createConsoleReplIO(
  options: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
    error?: NodeJS.WritableStream;
  } = {},
): ReplIO {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.error ?? process.stderr;
  const rl = createInterface({ input, output, terminal: true });
  let signal: AbortSignal | undefined;
  let activeRead: AbortController | undefined;

  return {
    async read(prompt) {
      const read = new AbortController();
      activeRead = read;
      // Combine the per-read controller with the active turn's signal so either
      // an idle Ctrl+C or a cancelled turn settles a pending question.
      const aborted = signal === undefined ? read.signal : AbortSignal.any([read.signal, signal]);
      try {
        return await rl.question(prompt, { signal: aborted });
      } catch {
        return undefined;
      } finally {
        activeRead = undefined;
      }
    },
    write(text) {
      output.write(text);
    },
    error(text) {
      errorOutput.write(text);
    },
    close() {
      activeRead?.abort();
      rl.close();
    },
    onInterrupt(handler) {
      rl.on("SIGINT", handler);
      return () => {
        rl.off("SIGINT", handler);
      };
    },
    setSignal(next) {
      signal = next;
    },
    cancelRead() {
      activeRead?.abort();
    },
  };
}

/**
 * Turn-based terminal REPL. Each non-command line is one agent run. History is
 * kept in memory and appended to the active session after every message, so a
 * crash can lose at most the message in flight.
 */
export async function runRepl(options: ReplOptions): Promise<number> {
  const { runtime, permissions, io } = options;
  let history: Message[] = [...runtime.history];
  let sessionId = runtime.sessionId;

  const commandHost = (): SlashCommandHost => ({
    provider: runtime.provider.id,
    model: runtime.model,
    cwd: runtime.cwd,
    tools: runtime.tools,
    history,
    sessionId,
    store: runtime.store,
    permissions,
    createSession: async () => {
      if (runtime.store === undefined) return undefined;
      const created = await runtime.store.create({
        cwd: runtime.cwd,
        provider: runtime.provider.id,
        model: runtime.model,
      });
      return created.info.id;
    },
  });

  let activeController: AbortController | undefined;
  let stopping = false;

  const interrupt = (): void => {
    if (stopping) return;
    if (activeController !== undefined) {
      activeController.abort();
      return;
    }
    // Idle: cancel the pending question; the read resolves as undefined and the
    // loop ends. Closing a readline interface alone does not settle `question()`.
    stopping = true;
    io.write("\n");
    io.cancelRead?.();
    io.close?.();
  };

  const removeInterrupt = io.onInterrupt?.(interrupt);
  const onExternalAbort = (): void => interrupt();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const onProcessSigint = (): void => interrupt();
  process.on("SIGINT", onProcessSigint);

  try {
    const providerLabel = `${runtime.provider.id}/${runtime.model}`;
    io.write(
      [
        `code_ai REPL — ${providerLabel}`,
        sessionId === undefined ? "Session: ephemeral" : `Session: ${sessionId}`,
        "Type /help for commands, /exit to leave.",
        "",
      ].join("\n"),
    );

    while (!stopping) {
      if (options.signal?.aborted) {
        io.error("code_ai: interrupted\n");
        break;
      }

      let line: string | undefined;
      try {
        line = await io.read("code_ai> ");
      } catch (error) {
        io.error(`code_ai: ${errorMessage(error)}\n`);
        break;
      }

      if (line === undefined) {
        if (!stopping) io.write("\n");
        break;
      }

      const prompt = line.trim();
      if (prompt.length === 0) continue;

      if (isSlashCommand(prompt)) {
        let result: Awaited<ReturnType<typeof runSlashCommand>>;
        try {
          result = await runSlashCommand(prompt, commandHost());
        } catch (error) {
          io.error(`code_ai: ${errorMessage(error)}\n`);
          continue;
        }
        if (result === undefined) continue;

        if (result.output !== undefined) io.write(`${result.output}\n`);
        if (result.error !== undefined) io.error(`code_ai: ${result.error}\n`);
        if (result.resetHistory === true) history = [];
        if (result.sessionId !== undefined) sessionId = result.sessionId;
        if (result.exit === true) break;
        continue;
      }

      const controller = new AbortController();
      activeController = controller;
      io.setSignal?.(controller.signal);

      try {
        const code = await runPrint(
          {
            provider: runtime.provider,
            model: runtime.model,
            prompt,
            history,
            system: runtime.system,
            tools: runtime.tools,
            permissions,
            cwd: runtime.cwd,
            ...(runtime.config.maxTokens !== undefined
              ? { maxTokens: runtime.config.maxTokens }
              : {}),
            ...(runtime.config.temperature !== undefined
              ? { temperature: runtime.config.temperature }
              : {}),
            ...(runtime.config.maxTurns !== undefined ? { maxTurns: runtime.config.maxTurns } : {}),
            contextLimit: runtime.contextLimit,
            signal: controller.signal,
            onMessage: async (message) => {
              history.push(message);
              if (runtime.store !== undefined && sessionId !== undefined) {
                await runtime.store.appendMessage(sessionId, message);
              }
            },
            onCompaction: async (event) => {
              history = [...event.messages];
              if (runtime.store !== undefined && sessionId !== undefined) {
                await runtime.store.appendCompaction(sessionId, {
                  summary: event.summary,
                  tokensBefore: event.tokensBefore,
                  tokensAfter: event.tokensAfter,
                  retained: [...event.messages.slice(1)],
                });
              }
            },
          },
          {
            stdout: (text) => io.write(text),
            stderr: (text) => io.error(text),
          },
        );

        if (code === 130 && options.signal?.aborted) break;
      } finally {
        activeController = undefined;
        io.setSignal?.(undefined);
        // A failed or interrupted run can leave a dangling tool call. Repair the
        // in-memory copy before the next turn; the on-disk loader does the same.
        history = sanitizeMessages(history);
      }
    }
  } finally {
    removeInterrupt?.();
    options.signal?.removeEventListener("abort", onExternalAbort);
    process.removeListener("SIGINT", onProcessSigint);
    io.setSignal?.(undefined);
  }

  return 0;
}

/**
 * Console permission prompter. The execution layer still makes the decision;
 * this only translates a request into a readable question and an answer.
 */
export function createReplPrompter(io: ReplIO): PermissionPrompter {
  return {
    async ask(request: PermissionRequest): Promise<PermissionPromptDecision> {
      const description =
        request.description !== undefined && request.description.trim().length > 0
          ? request.description.trim()
          : "This tool changes the workspace or runs a command.";
      const detail = summarizeInput(request.input);
      const answer = await io.read(
        [
          "",
          `Permission required: ${request.toolName}`,
          description,
          detail.length > 0 ? `Input: ${detail}` : "",
          "Allow? [y] once, [a] for this session, [n] deny: ",
        ]
          .filter((part) => part.length > 0)
          .join("\n"),
      );

      switch (answer?.trim().toLowerCase()) {
        case "y":
        case "yes":
          return { type: "allow" };
        case "a":
        case "always":
        case "session":
          return { type: "allow_session" };
        case "n":
        case "no":
          return { type: "deny" };
        default:
          return {
            type: "deny",
            reason: `Tool '${request.toolName}' was not approved.`,
          };
      }
    },
  };
}

function summarizeInput(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input) ?? "";
  } catch {
    return "";
  }
  return text.length > 500 ? `${text.slice(0, 497)}...` : text;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
