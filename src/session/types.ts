import type { Message } from "../types.js";

export interface SessionInfo {
  id: string;
  cwd: string;
  provider: string;
  model: string;
  createdAt: string;
}

export type SessionEntry =
  | ({ type: "session_info" } & SessionInfo)
  | { type: "message"; message: Message; ts: string }
  | ({ type: "compaction"; ts: string } & CompactionStats);

/** Token counts recorded with a compaction entry. */
export interface CompactionStats {
  summary: string;
  tokensBefore: number;
  tokensAfter: number;
  /** Recent messages kept verbatim after the summary, for exact resume. */
  retained?: Message[];
}

export interface LoadedSession {
  info: SessionInfo;
  messages: Message[];
  /** Non-fatal problems such as malformed or truncated JSONL lines. */
  warnings: string[];
}

export interface SessionCreateOptions {
  cwd: string;
  provider: string;
  model: string;
  /** Reuse this ID instead of generating one. */
  id?: string;
}
