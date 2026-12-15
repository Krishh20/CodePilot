import { Box, Text, useApp, useInput } from "ink";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { runAgent } from "../agent/loop.js";
import { DEFAULT_MAX_TURNS } from "../agent/types.js";
import { errorMessage, isAbortError } from "../errors.js";
import { isSlashCommand, runSlashCommand, type SlashCommandHost } from "../modes/commands.js";
import type { SessionPermissionManager } from "../permissions/index.js";
import type { AgentRuntime } from "../runtime.js";
import { sanitizeMessages } from "../session/index.js";
import type { Message } from "../types.js";
import type { PermissionBroker } from "./permission.js";
import { createTuiState, reduceTui, type TranscriptEntry, type TuiState } from "./state.js";

export interface TuiAppProps {
  runtime: AgentRuntime;
  permissions: SessionPermissionManager;
  broker: PermissionBroker;
  /** Submit one prompt automatically after the first render. */
  initialPrompt?: string;
}

export function TuiApp(props: TuiAppProps): React.JSX.Element {
  const { runtime, permissions, broker, initialPrompt } = props;
  const { exit } = useApp();
  const [state, setState] = useState<TuiState>(createTuiState);
  const [sessionId, setSessionId] = useState<string | undefined>(runtime.sessionId);
  const historyRef = useRef<Message[]>([...runtime.history]);
  const sessionRef = useRef<string | undefined>(runtime.sessionId);
  const busyRef = useRef(false);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const initialSubmittedRef = useRef(false);
  const pending = useSyncExternalStore(broker.subscribe, broker.getSnapshot, broker.getSnapshot);

  const persist = useCallback(
    async (message: Message): Promise<void> => {
      const activeSession = sessionRef.current;
      if (runtime.store === undefined || activeSession === undefined) return;
      await runtime.store.appendMessage(activeSession, message);
    },
    [runtime],
  );

  const executeCommand = useCallback(
    async (input: string): Promise<void> => {
      try {
        const host: SlashCommandHost = {
          provider: runtime.provider.id,
          model: runtime.model,
          cwd: runtime.cwd,
          tools: runtime.tools,
          history: historyRef.current,
          sessionId: sessionRef.current,
          store: runtime.store,
          permissions,
          createSession: async () => {
            if (runtime.store === undefined) return undefined;
            const created = await runtime.store.create({
              cwd: runtime.cwd,
              provider: runtime.provider.id,
              model: runtime.model,
            });
            return created.info.id;
          },
        };
        const result = await runSlashCommand(input, host);
        if (result === undefined) return;

        if (result.resetHistory === true) {
          historyRef.current = [];
          setState((current) => reduceTui(current, { type: "reset" }));
        }
        if (result.sessionId !== undefined) {
          sessionRef.current = result.sessionId;
          setSessionId(result.sessionId);
        }
        if (result.output !== undefined) {
          setState((current) => reduceTui(current, { type: "info", message: result.output ?? "" }));
        }
        if (result.error !== undefined) {
          setState((current) =>
            reduceTui(current, { type: "info", message: result.error ?? "", tone: "error" }),
          );
        }
        if (result.exit === true) exit(0);
      } catch (error) {
        setState((current) =>
          reduceTui(current, { type: "info", message: errorMessage(error), tone: "error" }),
        );
      }
    },
    [exit, permissions, runtime],
  );

  const submitPrompt = useCallback(
    async (raw: string): Promise<void> => {
      const prompt = raw.trim();
      if (prompt.length === 0 || busyRef.current) return;

      if (isSlashCommand(prompt)) {
        setState((current) => reduceTui(current, { type: "input", value: "" }));
        await executeCommand(prompt);
        return;
      }

      busyRef.current = true;
      setState((current) => reduceTui(current, { type: "submit", prompt }));

      const userMessage: Message = {
        role: "user",
        content: [{ type: "text", text: prompt }],
      };
      historyRef.current.push(userMessage);

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        await persist(userMessage);

        for await (const event of runAgent({
          provider: runtime.provider,
          model: runtime.model,
          messages: [...historyRef.current],
          system: runtime.system,
          tools: runtime.tools,
          permissions,
          cwd: runtime.cwd,
          maxTurns: runtime.config.maxTurns ?? DEFAULT_MAX_TURNS,
          contextLimit: runtime.contextLimit,
          ...(runtime.config.maxTokens !== undefined
            ? { maxTokens: runtime.config.maxTokens }
            : {}),
          ...(runtime.config.temperature !== undefined
            ? { temperature: runtime.config.temperature }
            : {}),
          signal: controller.signal,
        })) {
          switch (event.type) {
            case "text_delta":
              setState((current) => reduceTui(current, { type: "text_delta", text: event.text }));
              break;

            case "tool_start":
              setState((current) =>
                reduceTui(current, {
                  type: "tool_start",
                  id: event.id,
                  name: event.name,
                  input: event.input,
                }),
              );
              break;

            case "tool_end":
              setState((current) =>
                reduceTui(current, {
                  type: "tool_end",
                  id: event.id,
                  name: event.name,
                  content: event.content,
                  isError: event.isError,
                }),
              );
              break;

            case "assistant_message":
              historyRef.current.push(event.message);
              await persist(event.message);
              break;

            case "compaction": {
              historyRef.current = [...event.messages];
              const activeSession = sessionRef.current;
              if (runtime.store !== undefined && activeSession !== undefined) {
                await runtime.store.appendCompaction(activeSession, {
                  summary: event.summary,
                  tokensBefore: event.tokensBefore,
                  tokensAfter: event.tokensAfter,
                  retained: [...event.messages.slice(1)],
                });
              }
              setState((current) =>
                reduceTui(current, {
                  type: "info",
                  message: `Context compacted: ${event.removedMessages} messages, ${event.tokensBefore} → ${event.tokensAfter} tokens.`,
                }),
              );
              break;
            }

            case "tool_results":
              historyRef.current.push(event.message);
              await persist(event.message);
              break;

            case "done":
              historyRef.current = sanitizeMessages(event.messages);
              setState((current) =>
                reduceTui(current, {
                  type: "done",
                  turns: event.turns,
                  ...(event.usage !== undefined ? { usage: event.usage } : {}),
                }),
              );
              break;

            default:
              break;
          }
        }
      } catch (error) {
        historyRef.current = sanitizeMessages(historyRef.current);
        setState((current) =>
          reduceTui(
            current,
            isAbortError(error)
              ? { type: "interrupted" }
              : { type: "error", message: errorMessage(error) },
          ),
        );
      } finally {
        busyRef.current = false;
        abortRef.current = undefined;
        broker.cancel();
        setState((current) => reduceTui(current, { type: "idle" }));
      }
    },
    [broker, executeCommand, permissions, persist, runtime],
  );

  useEffect(() => {
    if (initialPrompt === undefined || initialSubmittedRef.current) return;
    initialSubmittedRef.current = true;
    void submitPrompt(initialPrompt);
  }, [initialPrompt, submitPrompt]);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      if (busyRef.current) {
        abortRef.current?.abort();
        broker.cancel("Interrupted by the user.");
      } else {
        exit(0);
      }
      return;
    }

    if (pending !== undefined) {
      const answer = input.trim().toLowerCase();
      if (answer === "y" || answer === "yes") {
        broker.respond({ type: "allow" });
      } else if (answer === "a" || answer === "always") {
        broker.respond({ type: "allow_session" });
      } else if (answer === "n" || answer === "no" || key.escape) {
        broker.respond({ type: "deny" });
      }
      return;
    }

    if (state.status === "running") return;

    if (key.return) {
      void submitPrompt(state.input);
      return;
    }

    if (key.ctrl && input === "u") {
      setState((current) => reduceTui(current, { type: "input", value: "" }));
      return;
    }

    if (key.backspace || key.delete) {
      setState((current) =>
        reduceTui(current, { type: "input", value: current.input.slice(0, -1) }),
      );
      return;
    }

    if (key.escape) {
      setState((current) => reduceTui(current, { type: "input", value: "" }));
      return;
    }

    if (input.length > 0 && !key.ctrl && !key.meta && !key.tab) {
      setState((current) => reduceTui(current, { type: "input", value: current.input + input }));
    }
  });

  return (
    <Box flexDirection="column">
      {state.entries.map((entry) => (
        <EntryView key={entry.id} entry={entry} />
      ))}

      {pending !== undefined ? (
        <PermissionView request={pending.request} />
      ) : state.status === "running" ? (
        <Text color="yellow">working… (Ctrl+C to cancel)</Text>
      ) : (
        <Box>
          <Text color="cyan">{"> "}</Text>
          <Text>{state.input}</Text>
          <Text inverse> </Text>
        </Box>
      )}

      <Text dimColor>{statusLine(runtime, sessionId, state)}</Text>
    </Box>
  );
}

function EntryView({ entry }: { entry: TranscriptEntry }): React.JSX.Element {
  switch (entry.kind) {
    case "user":
      return (
        <Box>
          <Text color="cyan" bold>
            {"> "}
          </Text>
          <Text>{entry.text}</Text>
        </Box>
      );

    case "assistant":
      return (
        <Box>
          <Text color="green">● </Text>
          <Text>
            {entry.text}
            {entry.streaming ? "▌" : ""}
          </Text>
        </Box>
      );

    case "tool": {
      const color =
        entry.status === "error" ? "red" : entry.status === "running" ? "yellow" : "gray";
      const marker = entry.status === "running" ? "◐" : entry.status === "error" ? "✗" : "✓";
      return (
        <Box flexDirection="column">
          <Text color={color}>
            {marker} {entry.name}
            {entry.detail.length > 0 ? ` ${entry.detail}` : ""}
          </Text>
          {entry.status !== "running" && entry.output.length > 0 ? (
            <Text dimColor>{entry.output}</Text>
          ) : null}
        </Box>
      );
    }

    case "info":
      return entry.tone === "error" ? (
        <Text color="red">{entry.text}</Text>
      ) : (
        <Text dimColor>{entry.text}</Text>
      );
  }
}

function PermissionView({
  request,
}: {
  request: { toolName: string; description?: string; input: unknown };
}): React.JSX.Element {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold color="yellow">
        Permission required: {request.toolName}
      </Text>
      {request.description !== undefined ? <Text>{request.description}</Text> : null}
      <Text dimColor>{formatPermissionInput(request.input)}</Text>
      <Text>
        <Text bold>[y]</Text> allow once · <Text bold>[a]</Text> allow for session ·{" "}
        <Text bold>[n]</Text> deny
      </Text>
    </Box>
  );
}

function statusLine(runtime: AgentRuntime, sessionId: string | undefined, state: TuiState): string {
  const parts = [`${runtime.provider.id}/${runtime.model}`];
  parts.push(sessionId === undefined ? "ephemeral" : `session ${sessionId}`);
  if (state.turns > 0) parts.push(`${state.turns} turn${state.turns === 1 ? "" : "s"}`);
  if (state.usage !== undefined) {
    parts.push(`${state.usage.inputTokens} in / ${state.usage.outputTokens} out`);
  }
  return ` ${parts.join(" · ")}`;
}

function formatPermissionInput(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input) ?? "";
  } catch {
    return "";
  }
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}
