import type { JsonSchema, ToolDefinition } from "../types.js";

export interface ToolContext {
  /** Working directory that file tools are confined to. */
  cwd: string;
  signal?: AbortSignal;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Mutating tools change the workspace or run commands and require permission. */
  mutating: boolean;
  execute(input: unknown, context: ToolContext): Promise<ToolResult>;
}

export function toToolDefinition(tool: Tool): ToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}
