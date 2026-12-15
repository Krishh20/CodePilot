import type { Tool } from "../tools/types.js";

export interface SystemPromptTool {
  name: string;
  description: string;
}

export interface SystemPromptOptions {
  cwd: string;
  platform?: string;
  tools?: readonly SystemPromptTool[];
  /** User or project instructions appended to the built-in prompt. */
  custom?: string;
  now?: Date;
}

const BUILT_IN_RULES = `How to work:
- Inspect the relevant files before editing them. Prefer targeted reads over guessing.
- Keep changes minimal, consistent with the surrounding code, and focused on the request.
- Use the tools to verify your work: run tests, builds, and type checks when they exist.
- Read-only tools run automatically. Mutating tools (write, edit, bash) may require approval; if a tool is denied, adapt or explain what is blocked.
- Never claim you ran a command or changed a file unless the corresponding tool succeeded.
- When you finish, summarize what changed and what you verified.`;

/**
 * Build the system prompt for a run. The prompt is deterministic for a given
 * date and tool set so it can be cached and asserted in tests.
 */
export function buildSystemPrompt(options: SystemPromptOptions): string {
  const platform = options.platform ?? process.platform;
  const date = (options.now ?? new Date()).toISOString().slice(0, 10);
  const tools = options.tools ?? [];

  const sections = [
    "You are code_ai, a terminal AI coding agent. You help with software engineering tasks in the user's workspace.",
    `Environment:
- Working directory: ${options.cwd}
- Platform: ${platform}
- Date: ${date}`,
    BUILT_IN_RULES,
  ];

  if (tools.length > 0) {
    const lines = tools.map((tool) => `- ${tool.name}: ${tool.description}`);
    sections.push(`Available tools:\n${lines.join("\n")}`);
  }

  const custom = options.custom?.trim();
  if (custom !== undefined && custom.length > 0) {
    sections.push(`Additional instructions:\n${custom}`);
  }

  return `${sections.join("\n\n")}\n`;
}

/** Convert the tool registry into the small shape the prompt builder needs. */
export function promptTools(tools: readonly Tool[]): SystemPromptTool[] {
  return tools.map((tool) => ({ name: tool.name, description: tool.description }));
}
