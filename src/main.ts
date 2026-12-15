import { createRequire } from "node:module";
import { type CliOptions, parseArgs, UsageError } from "./cli/args.js";
import { CodeAiError, errorMessage } from "./errors.js";
import { type CompactionEvent, runPrint } from "./modes/print.js";
import { createConsoleReplIO, createReplPrompter, type ReplIO, runRepl } from "./modes/repl.js";
import {
  createPermissionPolicy,
  createPrintPermissionManager,
  createSessionPermissionManager,
  type PermissionGrant,
  type PermissionPrompter,
} from "./permissions/index.js";
import { type AgentRuntime, createAgentRuntime } from "./runtime.js";
import { PermissionBroker } from "./tui/permission.js";
import { assertInteractiveTui, runTui, type TuiStreams } from "./tui/run.js";
import type { Message } from "./types.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

export const VERSION: string = pkg.version;

export const HELP_TEXT = `code_ai — a modular, provider-agnostic AI coding agent

Usage:
  code_ai [options] [prompt...]
  code_ai [options]              Start the interactive REPL in a terminal
  code_ai --tui [prompt...]      Start the Ink terminal UI
  code_ai --help
  code_ai --version

Options:
  -m, --model <id>     Model to use (default: the provider's default model)
      --provider <id>  Provider to use: gemini, anthropic, groq, or mock
      --tui            Launch the full-screen Ink UI (requires a TTY)
      --context-limit <tokens>
                       Context window size before compaction (default: model limit)
      --yolo           Auto-approve mutating tools in print and TUI modes
  -s, --session <id>   Resume session <id>, creating it if it does not exist
  -c, --continue       Resume the most recent session in this directory
  -h, --help           Show this help message and exit
  -v, --version        Print the version number and exit

Environment:
  CODE_AI_PROVIDER     Default provider (gemini, anthropic, groq, or mock)
  CODE_AI_MODEL        Default model id
  CODE_AI_MAX_TOKENS   Maximum output tokens per response
  CODE_AI_MAX_TURNS    Maximum agent turns per run
  CODE_AI_CONTEXT_LIMIT Context window in tokens before compaction (default: model limit)
  CODE_AI_HOME         Session and settings directory (default: ~/.code_ai)
  GEMINI_API_KEY       Gemini API key (GOOGLE_API_KEY is also accepted)
  ANTHROPIC_API_KEY    Anthropic API key
  GROQ_API_KEY         Groq API key

Settings are read from ~/.code_ai/settings.json and <project>/.code_ai/settings.json,
then overridden by environment variables and a project .env file.

Examples:
  code_ai "write a haiku about TypeScript"
  code_ai --provider mock "hello"
  code_ai --provider mock          # interactive REPL
  code_ai --tui                    # Ink terminal UI
  code_ai --session refactor-auth "continue the refactor"
`;

export interface MainIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface MainOptions {
  /** Working directory. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Environment source. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** OS home directory used for `~/.code_ai`. */
  homeDir?: string;
  /** Clock override, mostly for tests. */
  now?: () => Date;
  /**
   * Whether a bare invocation should start the REPL. The CLI entry point sets
   * this from the real TTY state; tests default to false so `main([])` is stable.
   */
  interactive?: boolean;
  /** Injected REPL IO, mostly for tests. */
  replIO?: ReplIO;
  /** Injected TUI streams, mostly for tests. */
  tuiStreams?: TuiStreams;
}

const defaultIO: MainIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export async function main(
  argv: readonly string[],
  io: MainIO = defaultIO,
  signal?: AbortSignal,
  options: MainOptions = {},
): Promise<number> {
  let cli: CliOptions;
  try {
    cli = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`code_ai: ${error.message}\n`);
      io.stderr("Run 'code_ai --help' for usage.\n");
      return 2;
    }
    throw error;
  }

  if (cli.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  if (cli.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }

  const interactive = options.interactive === true;
  const wantsTui = cli.tui;

  if (cli.prompt === undefined && !wantsTui && !interactive) {
    if (argv.length === 0) {
      io.stdout(HELP_TEXT);
      return 0;
    }
    io.stderr("code_ai: no prompt provided.\n");
    io.stderr("Run 'code_ai --help' for usage.\n");
    return 2;
  }

  try {
    if (wantsTui) assertInteractiveTui(options.tuiStreams);

    const autoSession = wantsTui || (interactive && cli.prompt === undefined);
    const runtime = await createAgentRuntime(cli, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      autoSession,
    });

    reportWarnings(runtime.warnings, io);

    if (wantsTui) {
      const broker = new PermissionBroker();
      const permissions = createInteractivePermissions(cli, runtime.config.permissions, broker);
      return await runTui({
        runtime,
        permissions,
        broker,
        ...(cli.prompt !== undefined ? { initialPrompt: cli.prompt } : {}),
        ...(options.tuiStreams !== undefined ? { streams: options.tuiStreams } : {}),
      });
    }

    if (cli.prompt === undefined) {
      const replIO = options.replIO ?? createConsoleReplIO();
      const permissions = createInteractivePermissions(
        cli,
        runtime.config.permissions,
        createReplPrompter(replIO),
      );

      try {
        return await runRepl({
          runtime,
          permissions,
          io: replIO,
          ...(signal !== undefined ? { signal } : {}),
        });
      } finally {
        replIO.close?.();
      }
    }

    return await runPrintMode(cli, runtime, io, signal);
  } catch (error) {
    io.stderr(`code_ai: ${errorMessage(error)}\n`);
    return error instanceof CodeAiError ? 2 : 1;
  }
}

async function runPrintMode(
  cli: CliOptions,
  runtime: AgentRuntime,
  io: MainIO,
  signal: AbortSignal | undefined,
): Promise<number> {
  if (runtime.sessionId !== undefined) {
    io.stderr(`[session] ${runtime.sessionId}\n`);
  }

  const store = runtime.store;
  const sessionId = runtime.sessionId;
  const onMessage =
    store !== undefined && sessionId !== undefined
      ? (message: Message): Promise<void> => store.appendMessage(sessionId, message)
      : undefined;
  const onCompaction =
    store !== undefined && sessionId !== undefined
      ? (event: CompactionEvent): Promise<void> =>
          store.appendCompaction(sessionId, {
            summary: event.summary,
            tokensBefore: event.tokensBefore,
            tokensAfter: event.tokensAfter,
            retained: [...event.messages.slice(1)],
          })
      : undefined;

  const controller = signal === undefined ? new AbortController() : undefined;
  const onSigint = controller === undefined ? undefined : (): void => controller.abort();
  if (controller !== undefined && onSigint !== undefined) {
    process.once("SIGINT", onSigint);
  }
  const activeSignal = signal ?? controller?.signal;

  try {
    return await runPrint(
      {
        provider: runtime.provider,
        model: runtime.model,
        prompt: cli.prompt ?? "",
        history: runtime.history,
        system: runtime.system,
        tools: runtime.tools,
        permissions: createPrintPermissionManager(cli.yolo, runtime.config.permissions),
        cwd: runtime.cwd,
        ...(runtime.config.maxTokens !== undefined ? { maxTokens: runtime.config.maxTokens } : {}),
        ...(runtime.config.temperature !== undefined
          ? { temperature: runtime.config.temperature }
          : {}),
        ...(runtime.config.maxTurns !== undefined ? { maxTurns: runtime.config.maxTurns } : {}),
        contextLimit: runtime.contextLimit,
        ...(activeSignal !== undefined ? { signal: activeSignal } : {}),
        ...(onMessage !== undefined ? { onMessage } : {}),
        ...(onCompaction !== undefined ? { onCompaction } : {}),
      },
      io,
    );
  } finally {
    if (onSigint !== undefined) process.removeListener("SIGINT", onSigint);
  }
}

/**
 * Interactive managers prompt only when no static grant applies. `--yolo` is a
 * CLI wildcard allow; project grants already come in as denials only.
 */
function createInteractivePermissions(
  cli: CliOptions,
  grants: readonly PermissionGrant[],
  prompter: PermissionPrompter,
) {
  const policyGrants: PermissionGrant[] = [];
  if (cli.yolo) policyGrants.push({ source: "cli", tool: "*", decision: "allow" });
  policyGrants.push(...grants);

  return createSessionPermissionManager(prompter, {
    policy: createPermissionPolicy({ grants: policyGrants }),
  });
}

function reportWarnings(warnings: readonly string[], io: MainIO): void {
  for (const warning of warnings) {
    io.stderr(`code_ai: session warning: ${warning}\n`);
  }
}
