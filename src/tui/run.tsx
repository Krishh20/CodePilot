import { render } from "ink";
import { CodeAiError } from "../errors.js";
import type { SessionPermissionManager } from "../permissions/index.js";
import type { AgentRuntime } from "../runtime.js";
import { TuiApp } from "./app.js";
import type { PermissionBroker } from "./permission.js";

export interface TuiStreams {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export interface TuiOptions {
  runtime: AgentRuntime;
  permissions: SessionPermissionManager;
  broker: PermissionBroker;
  initialPrompt?: string;
  streams?: TuiStreams;
}

/**
 * Reject non-interactive terminals before Ink tries to take over the screen.
 * The CLI maps this to exit code 2 with a clear hint instead of a broken UI.
 */
export function assertInteractiveTui(streams: TuiStreams = {}): void {
  const input = streams.stdin ?? process.stdin;
  const output = streams.stdout ?? process.stdout;
  const inputTty = (input as { isTTY?: boolean }).isTTY === true;
  const outputTty = (output as { isTTY?: boolean }).isTTY === true;

  if (!inputTty || !outputTty) {
    throw new CodeAiError(
      "The TUI requires an interactive terminal (stdin and stdout must be TTYs). " +
        "Run without --tui to use print mode.",
      { code: "not_a_tty" },
    );
  }
}

/**
 * Mount the Ink interface and wait for it to exit. Ctrl+C is handled by the app
 * itself so it can cancel an in-flight turn before leaving.
 */
export async function runTui(options: TuiOptions): Promise<number> {
  const streams = options.streams ?? {};
  assertInteractiveTui(streams);

  const instance = render(
    <TuiApp
      runtime={options.runtime}
      permissions={options.permissions}
      broker={options.broker}
      {...(options.initialPrompt !== undefined ? { initialPrompt: options.initialPrompt } : {})}
    />,
    {
      stdin: streams.stdin ?? process.stdin,
      stdout: streams.stdout ?? process.stdout,
      stderr: streams.stderr ?? process.stderr,
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    },
  );

  try {
    const result = await instance.waitUntilExit();
    return typeof result === "number" ? result : 0;
  } finally {
    options.broker.cancel();
  }
}
