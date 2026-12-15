import { readFile } from "node:fs/promises";
import { CodeAiError } from "../errors.js";
import { isProviderId, PROVIDER_IDS, type ProviderId } from "../providers/types.js";
import type { PermissionSettings, Settings, SettingsFile } from "./types.js";

const SETTINGS_KEYS = new Set([
  "provider",
  "model",
  "maxTokens",
  "temperature",
  "maxTurns",
  "contextLimit",
  "systemPrompt",
  "permissions",
]);

const PERMISSION_KEYS = new Set(["allow", "deny"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(source: string, message: string): CodeAiError {
  return new CodeAiError(`Invalid settings in ${source}: ${message}`, {
    code: "invalid_settings",
  });
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  source: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid(source, `unknown key '${key}'.`);
  }
}

function readString(
  value: Record<string, unknown>,
  key: string,
  source: string,
): string | undefined {
  const raw = value[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw invalid(source, `'${key}' must be a non-empty string.`);
  }
  return raw.trim();
}

function readPositiveInteger(
  value: Record<string, unknown>,
  key: string,
  source: string,
): number | undefined {
  const raw = value[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw invalid(source, `'${key}' must be a positive integer.`);
  }
  return raw;
}

function readTemperature(value: Record<string, unknown>, source: string): number | undefined {
  const raw = value.temperature;
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 2) {
    throw invalid(source, `'temperature' must be a number between 0 and 2.`);
  }
  return raw;
}

function readStringList(
  value: Record<string, unknown>,
  key: string,
  source: string,
): string[] | undefined {
  const raw = value[key];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw invalid(source, `'permissions.${key}' must be an array.`);

  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw invalid(source, `'permissions.${key}' entries must be non-empty strings.`);
    }
    result.push(entry.trim());
  }
  return result;
}

function parsePermissions(value: unknown, source: string): PermissionSettings | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid(source, `'permissions' must be an object.`);
  assertKnownKeys(value, PERMISSION_KEYS, source);

  const allow = readStringList(value, "allow", source);
  const deny = readStringList(value, "deny", source);

  const permissions: PermissionSettings = {};
  if (allow !== undefined) permissions.allow = allow;
  if (deny !== undefined) permissions.deny = deny;
  return permissions;
}

/**
 * Validate one settings object. Unknown keys are rejected so a typo cannot be
 * silently ignored; callers can still layer several validated settings objects.
 */
export function parseSettings(value: unknown, source: string): Settings {
  if (!isRecord(value)) throw invalid(source, "expected a JSON object.");
  assertKnownKeys(value, SETTINGS_KEYS, source);

  const settings: Settings = {};

  if (value.provider !== undefined) {
    const raw = readString(value, "provider", source);
    if (raw === undefined || !isProviderId(raw.toLowerCase())) {
      throw invalid(source, `'provider' must be one of: ${PROVIDER_IDS.join(", ")}.`);
    }
    settings.provider = raw.toLowerCase() as ProviderId;
  }

  const model = readString(value, "model", source);
  if (model !== undefined) settings.model = model;

  const maxTokens = readPositiveInteger(value, "maxTokens", source);
  if (maxTokens !== undefined) settings.maxTokens = maxTokens;

  const temperature = readTemperature(value, source);
  if (temperature !== undefined) settings.temperature = temperature;

  const maxTurns = readPositiveInteger(value, "maxTurns", source);
  if (maxTurns !== undefined) settings.maxTurns = maxTurns;

  const contextLimit = readPositiveInteger(value, "contextLimit", source);
  if (contextLimit !== undefined) settings.contextLimit = contextLimit;

  const systemPrompt = readString(value, "systemPrompt", source);
  if (systemPrompt !== undefined) settings.systemPrompt = systemPrompt;

  const permissions = parsePermissions(value.permissions, source);
  if (permissions !== undefined) settings.permissions = permissions;

  return settings;
}

/** Merge validated layers; later layers win field by field. */
export function mergeSettings(layers: readonly Settings[]): Settings {
  const merged: Settings = {};
  for (const layer of layers) {
    if (layer.provider !== undefined) merged.provider = layer.provider;
    if (layer.model !== undefined) merged.model = layer.model;
    if (layer.maxTokens !== undefined) merged.maxTokens = layer.maxTokens;
    if (layer.temperature !== undefined) merged.temperature = layer.temperature;
    if (layer.maxTurns !== undefined) merged.maxTurns = layer.maxTurns;
    if (layer.contextLimit !== undefined) merged.contextLimit = layer.contextLimit;
    if (layer.systemPrompt !== undefined) merged.systemPrompt = layer.systemPrompt;
    if (layer.permissions !== undefined) merged.permissions = layer.permissions;
  }
  return merged;
}

/** Read and validate one settings file. A missing file is not an error. */
export async function readSettingsFile(path: string): Promise<SettingsFile | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw new CodeAiError(`Could not read settings file ${path}: ${errorMessage(error)}`, {
      code: "settings_read_failed",
      cause: error,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CodeAiError(`Invalid JSON in settings file ${path}: ${errorMessage(error)}`, {
      code: "invalid_settings_json",
      cause: error,
    });
  }

  return { path, settings: parseSettings(parsed, path) };
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
