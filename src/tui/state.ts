import type { Usage } from "../types.js";

export type TuiStatus = "idle" | "running" | "exiting";

export type TranscriptEntry =
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "assistant"; text: string; streaming: boolean }
  | {
      id: number;
      kind: "tool";
      callId: string;
      name: string;
      detail: string;
      status: "running" | "done" | "error";
      output: string;
    }
  | { id: number; kind: "info"; text: string; tone: "info" | "error" };

export interface TuiState {
  entries: TranscriptEntry[];
  nextId: number;
  input: string;
  status: TuiStatus;
  turns: number;
  usage: Usage | undefined;
}

export type TuiAction =
  | { type: "input"; value: string }
  | { type: "submit"; prompt: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_start"; id: string; name: string; input: unknown }
  | { type: "tool_end"; id: string; name: string; content: string; isError: boolean }
  | { type: "done"; turns: number; usage?: Usage }
  | { type: "error"; message: string }
  | { type: "interrupted" }
  | { type: "info"; message: string; tone?: "info" | "error" }
  | { type: "idle" }
  | { type: "reset" };

const MAX_TRANSCRIPT = 400;
const MAX_TOOL_OUTPUT = 600;

export function createTuiState(): TuiState {
  return {
    entries: [],
    nextId: 1,
    input: "",
    status: "idle",
    turns: 0,
    usage: undefined,
  };
}

export function reduceTui(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case "input":
      return { ...state, input: action.value };

    case "submit": {
      const prompt = action.prompt.trim();
      if (prompt.length === 0) return state;
      return push(
        {
          ...state,
          input: "",
          status: "running",
        },
        { kind: "user", text: prompt },
      );
    }

    case "text_delta": {
      if (action.text.length === 0) return state;
      const last = state.entries[state.entries.length - 1];
      if (last !== undefined && last.kind === "assistant" && last.streaming) {
        const entries = [...state.entries];
        entries[entries.length - 1] = { ...last, text: last.text + action.text };
        return { ...state, entries };
      }
      return push(state, { kind: "assistant", text: action.text, streaming: true });
    }

    case "tool_start": {
      const entries = state.entries.map((entry) =>
        entry.kind === "assistant" && entry.streaming ? { ...entry, streaming: false } : entry,
      );
      return push(
        { ...state, entries },
        {
          kind: "tool",
          callId: action.id,
          name: action.name,
          detail: formatToolDetail(action.input),
          status: "running",
          output: "",
        },
      );
    }

    case "tool_end": {
      const entries = [...state.entries];
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry === undefined) continue;
        if (entry.kind !== "tool" || entry.callId !== action.id) continue;
        entries[index] = {
          ...entry,
          name: action.name,
          status: action.isError ? "error" : "done",
          output: truncate(action.content, MAX_TOOL_OUTPUT),
        };
        break;
      }
      return { ...state, entries };
    }

    case "done": {
      const entries = state.entries.map((entry) =>
        entry.kind === "assistant" && entry.streaming ? { ...entry, streaming: false } : entry,
      );
      return {
        ...state,
        entries,
        status: "idle",
        turns: action.turns,
        ...(action.usage !== undefined ? { usage: action.usage } : {}),
      };
    }

    case "error": {
      return push(
        {
          ...state,
          status: "idle",
          entries: state.entries.map((entry) =>
            entry.kind === "assistant" && entry.streaming ? { ...entry, streaming: false } : entry,
          ),
        },
        { kind: "info", text: action.message, tone: "error" },
      );
    }

    case "interrupted":
      return push(
        {
          ...state,
          status: "idle",
          entries: state.entries.map((entry) =>
            entry.kind === "assistant" && entry.streaming ? { ...entry, streaming: false } : entry,
          ),
        },
        { kind: "info", text: "Interrupted.", tone: "info" },
      );

    case "info":
      return push(state, { kind: "info", text: action.message, tone: action.tone ?? "info" });

    case "idle":
      return {
        ...state,
        status: "idle",
        entries: state.entries.map((entry) =>
          entry.kind === "assistant" && entry.streaming ? { ...entry, streaming: false } : entry,
        ),
      };

    case "reset":
      return {
        ...createTuiState(),
        nextId: state.nextId,
      };
  }
}

export function formatToolDetail(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input) ?? "";
  } catch {
    return "";
  }
  return truncate(text, 120);
}

function push(
  state: TuiState,
  entry:
    | { kind: "user"; text: string }
    | { kind: "assistant"; text: string; streaming: boolean }
    | {
        kind: "tool";
        callId: string;
        name: string;
        detail: string;
        status: "running" | "done" | "error";
        output: string;
      }
    | { kind: "info"; text: string; tone: "info" | "error" },
): TuiState {
  const entries = [...state.entries, { id: state.nextId, ...entry } as TranscriptEntry];
  return {
    ...state,
    entries: entries.length > MAX_TRANSCRIPT ? entries.slice(-MAX_TRANSCRIPT) : entries,
    nextId: state.nextId + 1,
  };
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}
