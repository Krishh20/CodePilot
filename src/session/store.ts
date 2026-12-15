import { randomUUID } from "node:crypto";
import { access, appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSummaryMessage } from "../context.js";
import { CodeAiError } from "../errors.js";
import type { ContentBlock, Message } from "../types.js";
import { sanitizeMessages } from "./sanitize.js";
import type {
  CompactionStats,
  LoadedSession,
  SessionCreateOptions,
  SessionEntry,
  SessionInfo,
} from "./types.js";

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SESSION_SUFFIX = ".jsonl";

export interface SessionStoreOptions {
  /** Base directory containing `sessions/`. Defaults to `~/.code_ai`. */
  homeDir?: string;
  /** Overrides the full sessions directory (useful in tests). */
  directory?: string;
  now?: () => Date;
  idFactory?: (date: Date) => string;
}

export interface CreateSessionResult {
  info: SessionInfo;
  created: boolean;
}

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id);
}

/**
 * Append-only JSONL session store. Every write appends one complete line, so a
 * crash can lose at most the final line. Loading skips malformed lines and
 * reports them as warnings instead of failing the whole session.
 */
export class SessionStore {
  readonly directory: string;
  private readonly now: () => Date;
  private readonly idFactory: (date: Date) => string;

  constructor(options: SessionStoreOptions = {}) {
    const home = options.homeDir ?? join(homedir(), ".code_ai");
    this.directory = options.directory ?? join(home, "sessions");
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? defaultSessionId;
  }

  pathFor(id: string): string {
    assertValidSessionId(id);
    return join(this.directory, `${id}${SESSION_SUFFIX}`);
  }

  async exists(id: string): Promise<boolean> {
    const path = this.pathFor(id);
    try {
      await access(path);
      return true;
    } catch (error) {
      if (isMissingFile(error)) return false;
      throw new CodeAiError(`Could not access session '${id}': ${errorMessage(error)}`, {
        code: "session_read_failed",
        cause: error,
      });
    }
  }

  /** Create a session, or return the existing one when the ID is already used. */
  async create(options: SessionCreateOptions): Promise<CreateSessionResult> {
    const id = options.id ?? this.idFactory(this.now());
    assertValidSessionId(id);

    if (await this.exists(id)) {
      const loaded = await this.load(id);
      return { info: loaded.info, created: false };
    }

    const info: SessionInfo = {
      id,
      cwd: options.cwd,
      provider: options.provider,
      model: options.model,
      createdAt: this.now().toISOString(),
    };

    await this.writeEntry(id, { type: "session_info", ...info }, false);
    return { info, created: true };
  }

  async appendEntry(id: string, entry: SessionEntry): Promise<void> {
    await this.writeEntry(id, entry, true);
  }

  async appendMessage(id: string, message: Message): Promise<void> {
    await this.appendEntry(id, {
      type: "message",
      message,
      ts: this.now().toISOString(),
    });
  }

  /** Record that older messages were replaced by a summary. */
  async appendCompaction(id: string, compaction: CompactionStats): Promise<void> {
    const entry: SessionEntry = {
      type: "compaction",
      summary: compaction.summary,
      tokensBefore: compaction.tokensBefore,
      tokensAfter: compaction.tokensAfter,
      ts: this.now().toISOString(),
      ...(compaction.retained !== undefined ? { retained: compaction.retained } : {}),
    };
    await this.appendEntry(id, entry);
  }

  async load(id: string): Promise<LoadedSession> {
    const path = this.pathFor(id);

    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (isMissingFile(error)) {
        throw new CodeAiError(`Session '${id}' was not found at ${path}.`, {
          code: "session_not_found",
        });
      }
      throw new CodeAiError(`Could not read session '${id}': ${errorMessage(error)}`, {
        code: "session_read_failed",
        cause: error,
      });
    }

    const warnings: string[] = [];
    let info: SessionInfo | undefined;
    let messages: Message[] = [];
    const lines = text.split(/\r?\n/u);

    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        warnings.push(`line ${index + 1}: invalid JSON was skipped`);
        return;
      }

      const entry = parseEntry(parsed);
      if (entry === undefined) {
        warnings.push(`line ${index + 1}: unrecognized session entry was skipped`);
        return;
      }

      switch (entry.type) {
        case "session_info":
          if (info === undefined) {
            info = {
              id: entry.id,
              cwd: entry.cwd,
              provider: entry.provider,
              model: entry.model,
              createdAt: entry.createdAt,
            };
            if (entry.id !== id) {
              warnings.push(
                `line ${index + 1}: session id '${entry.id}' does not match file name '${id}'`,
              );
            }
          }
          break;

        case "message":
          messages.push(entry.message);
          break;

        case "compaction":
          messages = [
            createSummaryMessage(entry.summary),
            ...(entry.retained !== undefined ? entry.retained : []),
          ];
          break;
      }
    });

    if (info === undefined) {
      throw new CodeAiError(`Session '${id}' has no session_info record.`, {
        code: "invalid_session",
      });
    }

    return { info, messages: sanitizeMessages(messages), warnings };
  }

  /** List readable sessions, newest first. Corrupt files are skipped. */
  async list(): Promise<SessionInfo[]> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw new CodeAiError(`Could not list sessions: ${errorMessage(error)}`, {
        code: "session_read_failed",
        cause: error,
      });
    }

    const sessions: SessionInfo[] = [];
    for (const name of names) {
      if (!name.endsWith(SESSION_SUFFIX)) continue;
      const id = name.slice(0, -SESSION_SUFFIX.length);
      if (!isValidSessionId(id)) continue;
      try {
        const loaded = await this.load(id);
        sessions.push(loaded.info);
      } catch {
        // A corrupt or unreadable session should not hide the healthy ones.
      }
    }

    sessions.sort((a, b) => {
      const byDate = b.createdAt.localeCompare(a.createdAt);
      return byDate !== 0 ? byDate : b.id.localeCompare(a.id);
    });
    return sessions;
  }

  /** Most recent session, optionally limited to one working directory. */
  async latest(cwd?: string): Promise<SessionInfo | undefined> {
    const sessions = await this.list();
    return sessions.find((session) => cwd === undefined || session.cwd === cwd);
  }

  private async writeEntry(
    id: string,
    entry: SessionEntry,
    requireExisting: boolean,
  ): Promise<void> {
    const path = this.pathFor(id);
    if (requireExisting && !(await this.exists(id))) {
      throw new CodeAiError(`Session '${id}' does not exist.`, {
        code: "session_not_found",
      });
    }

    try {
      await mkdir(this.directory, { recursive: true });
      await appendFile(path, `${JSON.stringify(entry)}\n`, "utf8");
    } catch (error) {
      throw new CodeAiError(`Could not write session '${id}': ${errorMessage(error)}`, {
        code: "session_write_failed",
        cause: error,
      });
    }
  }
}

export function createSessionStore(options: SessionStoreOptions = {}): SessionStore {
  return new SessionStore(options);
}

function defaultSessionId(date: Date): string {
  const stamp = date
    .toISOString()
    .replace(/\.\d{3}Z$/u, "")
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace("T", "-");
  return `${stamp}-${randomUUID().slice(0, 8)}`;
}

function assertValidSessionId(id: string): void {
  if (!isValidSessionId(id)) {
    throw new CodeAiError(
      `Invalid session id '${id}'. Use letters, digits, '.', '_' or '-' (max 128 characters).`,
      { code: "invalid_session_id" },
    );
  }
}

function parseEntry(value: unknown): SessionEntry | undefined {
  if (!isRecord(value)) return undefined;

  switch (value.type) {
    case "session_info":
      if (
        isNonEmptyString(value.id) &&
        isNonEmptyString(value.cwd) &&
        isNonEmptyString(value.provider) &&
        isNonEmptyString(value.model) &&
        isNonEmptyString(value.createdAt) &&
        isValidSessionId(value.id)
      ) {
        return {
          type: "session_info",
          id: value.id,
          cwd: value.cwd,
          provider: value.provider,
          model: value.model,
          createdAt: value.createdAt,
        };
      }
      return undefined;

    case "message":
      if (isMessage(value.message) && isNonEmptyString(value.ts)) {
        return { type: "message", message: value.message, ts: value.ts };
      }
      return undefined;

    case "compaction": {
      const retained = value.retained;
      if (retained !== undefined && !isMessageArray(retained)) return undefined;
      if (
        typeof value.summary === "string" &&
        isNonNegativeNumber(value.tokensBefore) &&
        isNonNegativeNumber(value.tokensAfter) &&
        isNonEmptyString(value.ts)
      ) {
        return {
          type: "compaction",
          summary: value.summary,
          tokensBefore: value.tokensBefore,
          tokensAfter: value.tokensAfter,
          ts: value.ts,
          ...(retained !== undefined ? { retained } : {}),
        };
      }
      return undefined;
    }

    default:
      return undefined;
  }
}

function isMessage(value: unknown): value is Message {
  if (!isRecord(value)) return false;
  if (value.role !== "user" && value.role !== "assistant") return false;
  if (!Array.isArray(value.content)) return false;
  return value.content.every((block) => isContentBlock(block));
}

function isMessageArray(value: unknown): value is Message[] {
  return Array.isArray(value) && value.every((entry) => isMessage(entry));
}

function isContentBlock(value: unknown): value is ContentBlock {
  if (!isRecord(value)) return false;

  switch (value.type) {
    case "text":
      return typeof value.text === "string";

    case "tool_use":
      return (
        isNonEmptyString(value.id) &&
        isNonEmptyString(value.name) &&
        "input" in value &&
        (value.signature === undefined || typeof value.signature === "string")
      );

    case "tool_result":
      return (
        isNonEmptyString(value.toolUseId) &&
        typeof value.content === "string" &&
        (value.isError === undefined || typeof value.isError === "boolean") &&
        (value.name === undefined || typeof value.name === "string")
      );

    default:
      return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
