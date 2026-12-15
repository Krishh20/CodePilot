import type { SessionPermissionManager } from "../permissions/index.js";
import type { SessionStore } from "../session/index.js";
import type { Tool } from "../tools/types.js";
import type { Message } from "../types.js";

/**
 * The small surface a slash command needs from the active runtime. Keeping it
 * explicit means the REPL and the Ink TUI share one command implementation
 * without importing either UI layer.
 */
export interface SlashCommandHost {
  provider: string;
  model: string;
  cwd: string;
  tools: readonly Tool[];
  history: readonly Message[];
  sessionId: string | undefined;
  store: SessionStore | undefined;
  permissions: Pick<SessionPermissionManager, "listSessionGrants" | "clearSessionGrants">;
  /** Create a fresh session, or return undefined when sessions are disabled. */
  createSession: () => Promise<string | undefined>;
}

export interface SlashCommandResult {
  /** Text to show in the transcript. */
  output?: string;
  /** Error text to show in the transcript. */
  error?: string;
  /** The user asked to leave the current UI. */
  exit?: boolean;
  /** A new session was created; discard in-memory history. */
  resetHistory?: boolean;
  /** New active session id, when one was created. */
  sessionId?: string;
}

const HELP_TEXT = `Commands:
  /help          Show this help
  /session       Show the active session
  /new           Start a new session
  /tools         List available tools
  /permissions   List session permission grants
  /exit, /quit   Leave code_ai

Anything else is sent to the model.`;

/**
 * Execute one slash command. Returns undefined for ordinary prompts so callers
 * can fall through to the agent.
 */
export async function runSlashCommand(
  input: string,
  host: SlashCommandHost,
): Promise<SlashCommandResult | undefined> {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return undefined;

  const separator = trimmed.search(/\s/u);
  const name = (separator === -1 ? trimmed.slice(1) : trimmed.slice(1, separator)).toLowerCase();

  switch (name) {
    case "help":
      return { output: HELP_TEXT };

    case "exit":
    case "quit":
      return { exit: true };

    case "session":
      return { output: sessionReport(host) };

    case "new":
      return newSession(host);

    case "tools":
      return { output: toolsReport(host.tools) };

    case "permissions":
      return { output: permissionsReport(host.permissions.listSessionGrants()) };

    default:
      return {
        error:
          name.length > 0
            ? `Unknown command '/${name}'. Type /help for commands.`
            : "Type /help for commands.",
      };
  }
}

/** True when a line should be treated as a command rather than a prompt. */
export function isSlashCommand(input: string): boolean {
  return input.trimStart().startsWith("/");
}

export function sessionReport(host: SlashCommandHost): string {
  if (host.sessionId === undefined || host.store === undefined) {
    return `Sessions are not enabled.\nWorking directory: ${host.cwd}\nProvider: ${host.provider}\nModel: ${host.model}`;
  }

  return [
    `Session: ${host.sessionId}`,
    `Directory: ${host.cwd}`,
    `Provider: ${host.provider}`,
    `Model: ${host.model}`,
    `Messages: ${host.history.length}`,
    `File: ${host.store.pathFor(host.sessionId)}`,
  ].join("\n");
}

export function toolsReport(tools: readonly Tool[]): string {
  if (tools.length === 0) return "No tools are configured.";
  const lines = tools.map(
    (tool) => `- ${tool.name} (${tool.mutating ? "mutating" : "read-only"}): ${tool.description}`,
  );
  return `Tools:\n${lines.join("\n")}`;
}

export function permissionsReport(grants: readonly string[]): string {
  if (grants.length === 0) {
    return "No session permission grants. Mutating tools will prompt each time.";
  }
  return `Session permission grants:\n${grants.map((tool) => `- ${tool}`).join("\n")}`;
}

async function newSession(host: SlashCommandHost): Promise<SlashCommandResult> {
  const sessionId = await host.createSession();
  host.permissions.clearSessionGrants();

  if (sessionId === undefined) {
    return {
      output: "Sessions are not enabled; cleared the current conversation.",
      resetHistory: true,
    };
  }

  return {
    output: `Started session ${sessionId}.`,
    resetHistory: true,
    sessionId,
  };
}
