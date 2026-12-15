import { readFile } from "node:fs/promises";
import { CodeAiError } from "../errors.js";
import { isProviderId, PROVIDER_IDS, type ProviderId } from "../providers/types.js";
import type { Settings } from "./types.js";

/**
 * Parse a small, predictable subset of `.env`: `KEY=value`, optional `export`,
 * `#` comments, and single- or double-quoted values. No variable expansion is
 * performed. Malformed lines are skipped rather than aborting startup.
 */
export function parseDotenv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  const lines = text.replace(/^\uFEFF/u, "").split(/\r?\n/u);

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(trimmed);
    if (match === null) continue;
    const key = match[1];
    const raw = match[2];
    if (key === undefined || raw === undefined) continue;
    values.set(key, parseValue(raw));
  }

  return values;
}

function parseValue(raw: string): string {
  const trimmed = raw.trim();
  const quote = trimmed[0];
  if ((quote === '"' || quote === "'") && trimmed.endsWith(quote) && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    if (quote === "'") return inner;
    return inner
      .replaceAll("\\n", "\n")
      .replaceAll("\\r", "\r")
      .replaceAll("\\t", "\t")
      .replaceAll('\\"', '"');
  }

  const comment = trimmed.search(/\s#/u);
  return (comment >= 0 ? trimmed.slice(0, comment) : trimmed).trim();
}

/**
 * Apply a `.env` file to an environment object without overriding variables that
 * already exist. Returns true when the file was present.
 */
export async function applyDotenvFile(path: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw new CodeAiError(`Could not read ${path}: ${errorMessage(error)}`, {
      code: "dotenv_read_failed",
      cause: error,
    });
  }

  for (const [key, value] of parseDotenv(text)) {
    if (env[key] === undefined) env[key] = value;
  }
  return true;
}

function envString(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

function envInteger(env: NodeJS.ProcessEnv, key: string, minimum: number): number | undefined {
  const raw = envString(env, key);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    throw new CodeAiError(
      `Environment variable ${key} must be an integer >= ${minimum} (got '${raw}').`,
      { code: "invalid_environment" },
    );
  }
  return value;
}

function envTemperature(env: NodeJS.ProcessEnv): number | undefined {
  const raw = envString(env, "CODE_AI_TEMPERATURE");
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 2) {
    throw new CodeAiError(
      `Environment variable CODE_AI_TEMPERATURE must be between 0 and 2 (got '${raw}').`,
      { code: "invalid_environment" },
    );
  }
  return value;
}

/**
 * Read settings from environment variables. `.env` values are applied to the
 * process environment first, so they are handled here too.
 */
export function readEnvSettings(env: NodeJS.ProcessEnv): Settings {
  const settings: Settings = {};

  const provider = envString(env, "CODE_AI_PROVIDER");
  if (provider !== undefined) {
    const normalized = provider.toLowerCase();
    if (!isProviderId(normalized)) {
      throw new CodeAiError(
        `Environment variable CODE_AI_PROVIDER must be one of: ${PROVIDER_IDS.join(", ")} (got '${provider}').`,
        { code: "invalid_environment" },
      );
    }
    settings.provider = normalized as ProviderId;
  }

  const model = envString(env, "CODE_AI_MODEL");
  if (model !== undefined) settings.model = model;

  const maxTokens = envInteger(env, "CODE_AI_MAX_TOKENS", 1);
  if (maxTokens !== undefined) settings.maxTokens = maxTokens;

  const temperature = envTemperature(env);
  if (temperature !== undefined) settings.temperature = temperature;

  const maxTurns = envInteger(env, "CODE_AI_MAX_TURNS", 1);
  if (maxTurns !== undefined) settings.maxTurns = maxTurns;

  const contextLimit = envInteger(env, "CODE_AI_CONTEXT_LIMIT", 1);
  if (contextLimit !== undefined) settings.contextLimit = contextLimit;

  const systemPrompt = envString(env, "CODE_AI_SYSTEM_PROMPT");
  if (systemPrompt !== undefined) settings.systemPrompt = systemPrompt;

  return settings;
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
