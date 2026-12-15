import type { PermissionGrant } from "../permissions/index.js";
import type { ProviderId } from "../providers/types.js";

export interface PermissionSettings {
  /** Tool names (or `"*"`) that may run without prompting. Ignored in project settings. */
  allow?: string[];
  /** Tool names (or `"*"`) that are always denied. */
  deny?: string[];
}

/**
 * User-editable settings. Every field is optional; later layers override earlier
 * ones. API keys are deliberately absent: they only come from the environment.
 */
export interface Settings {
  provider?: ProviderId;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  maxTurns?: number;
  /** Effective context window in tokens; compaction triggers at 75%. */
  contextLimit?: number;
  /** Appended to the built-in system prompt as project or user instructions. */
  systemPrompt?: string;
  permissions?: PermissionSettings;
}

export interface SettingsFile {
  path: string;
  settings: Settings;
}

export interface ConfigFiles {
  global: string;
  project: string;
  dotenv?: string;
}

/**
 * Fully resolved configuration. Fields are explicit `undefined` rather than
 * optional so callers can read them without conditional spreads.
 */
export interface ResolvedConfig {
  provider: ProviderId | undefined;
  model: string | undefined;
  maxTokens: number | undefined;
  temperature: number | undefined;
  maxTurns: number | undefined;
  contextLimit: number | undefined;
  systemPrompt: string | undefined;
  /** Static grants from settings; CLI grants are added by the caller. */
  permissions: readonly PermissionGrant[];
  /** `$CODE_AI_HOME` (default `~/.code_ai`). */
  codeAiHome: string;
  sessionDir: string;
  files: ConfigFiles;
}
