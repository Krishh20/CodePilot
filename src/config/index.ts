import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PermissionGrant, PermissionSource } from "../permissions/index.js";
import { applyDotenvFile, readEnvSettings } from "./env.js";
import { mergeSettings, readSettingsFile } from "./settings.js";
import type { ConfigFiles, ResolvedConfig, Settings } from "./types.js";

export { applyDotenvFile, parseDotenv, readEnvSettings } from "./env.js";
export { mergeSettings, parseSettings, readSettingsFile } from "./settings.js";
export type {
  ConfigFiles,
  PermissionSettings,
  ResolvedConfig,
  Settings,
  SettingsFile,
} from "./types.js";

export interface LoadConfigOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** OS home directory, used for `~` and the default `~/.code_ai`. */
  home?: string;
}

const GLOBAL_SOURCE: PermissionSource = "global";
const PROJECT_SOURCE: PermissionSource = "project";

/**
 * Discover configuration for one run.
 *
 * Precedence is global settings → project settings → environment variables.
 * A project `.env` is applied to the environment first, but existing shell
 * variables win. Project permissions are reduced to denials: a cloned
 * repository can never grant itself a mutating tool.
 */
export async function loadConfig(options: LoadConfigOptions = {}): Promise<ResolvedConfig> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const homeBase = options.home ?? homedir();

  const dotenvPath = join(cwd, ".env");
  const dotenvLoaded = await applyDotenvFile(dotenvPath, env);

  const globalPath = join(homeBase, ".code_ai", "settings.json");
  const projectPath = join(cwd, ".code_ai", "settings.json");
  const [globalFile, projectFile] = await Promise.all([
    readSettingsFile(globalPath),
    readSettingsFile(projectPath),
  ]);

  const envSettings = readEnvSettings(env);
  const merged = mergeSettings([
    globalFile?.settings ?? {},
    projectFile?.settings ?? {},
    envSettings,
  ]);

  const homeValue = env.CODE_AI_HOME?.trim();
  const codeAiHome =
    homeValue !== undefined && homeValue.length > 0
      ? resolve(cwd, expandHome(homeValue, homeBase))
      : join(homeBase, ".code_ai");

  const files: ConfigFiles = { global: globalPath, project: projectPath };
  if (dotenvLoaded) files.dotenv = dotenvPath;

  return {
    provider: merged.provider,
    model: merged.model,
    maxTokens: merged.maxTokens,
    temperature: merged.temperature,
    maxTurns: merged.maxTurns,
    contextLimit: merged.contextLimit,
    systemPrompt: merged.systemPrompt,
    permissions: [
      ...grantsFrom(globalFile?.settings, GLOBAL_SOURCE),
      ...grantsFrom(projectFile?.settings, PROJECT_SOURCE),
    ],
    codeAiHome,
    sessionDir: join(codeAiHome, "sessions"),
    files,
  };
}

function grantsFrom(settings: Settings | undefined, source: PermissionSource): PermissionGrant[] {
  const permissions = settings?.permissions;
  if (permissions === undefined) return [];

  const grants: PermissionGrant[] = [];

  // Project settings may only deny; allowing them to grant would let a cloned
  // repository approve its own writes and shell commands.
  if (source !== "project") {
    for (const tool of permissions.allow ?? []) {
      grants.push({ source, tool, decision: "allow" });
    }
  }
  for (const tool of permissions.deny ?? []) {
    grants.push({ source, tool, decision: "deny" });
  }

  return grants;
}

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(home, value.slice(2));
  }
  return value;
}
