import { BashTool } from "./bash.js";
import { EditTool } from "./edit.js";
import { FindTool } from "./find.js";
import { GitDiffTool, GitLogTool, GitStatusTool } from "./git.js";
import { GrepTool } from "./grep.js";
import { LsTool } from "./ls.js";
import { ReadTool } from "./read.js";
import type { Tool } from "./types.js";
import { WriteTool } from "./write.js";

export { BashTool, DEFAULT_BASH_OUTPUT_BYTES, DEFAULT_BASH_TIMEOUT_MS } from "./bash.js";
export { EditTool } from "./edit.js";
export { DEFAULT_FIND_LIMIT, FindTool, MAX_FIND_LIMIT } from "./find.js";
export {
  DEFAULT_GIT_OUTPUT_BYTES,
  DEFAULT_GIT_TIMEOUT_MS,
  GitDiffTool,
  GitLogTool,
  GitStatusTool,
} from "./git.js";
export { DEFAULT_GREP_LIMIT, GrepTool, MAX_GREP_LIMIT } from "./grep.js";
export { LsTool } from "./ls.js";
export { isWithinRoot, OutsideRootError, resolveForWrite, resolveWithinRoot } from "./paths.js";
export { DEFAULT_READ_LIMIT, MAX_READ_LIMIT, ReadTool } from "./read.js";
export { type Tool, type ToolContext, type ToolResult, toToolDefinition } from "./types.js";
export { WriteTool } from "./write.js";

export function createDefaultTools(): Tool[] {
  return [
    new ReadTool(),
    new WriteTool(),
    new EditTool(),
    new LsTool(),
    new FindTool(),
    new GrepTool(),
    new BashTool(),
    new GitStatusTool(),
    new GitLogTool(),
    new GitDiffTool(),
  ];
}
