import { DEFAULT_COMPACTION_KEEP_MESSAGES, shouldCompact } from "../context.js";
import { CodeAiError, errorMessage, isAbortError } from "../errors.js";
import { readOnlyPermissions } from "../permissions/index.js";
import type { PermissionManager } from "../permissions/types.js";
import { getContextWindow } from "../providers/models.js";
import type { CompletionOptions } from "../providers/types.js";
import { type Tool, toToolDefinition } from "../tools/index.js";
import type {
  ContentBlock,
  FinishReason,
  Message,
  ToolResultBlock,
  ToolUseBlock,
  Usage,
} from "../types.js";
import { compactHistory } from "./compaction.js";
import { type AgentEvent, type AgentOptions, DEFAULT_MAX_TURNS } from "./types.js";

interface PendingToolCall {
  id: string;
  name: string;
  args: string;
  signature?: string;
  ended: boolean;
}

type ParsedArguments = { ok: true; value: unknown } | { ok: false; error: string };

/**
 * Run the agent loop until the model stops or the turn budget is exhausted.
 *
 * Text is forwarded as it arrives. Tool calls are assembled only after
 * `tool_call_end`, then executed sequentially through a single permission gate.
 * Tool results are appended as a user message and the model gets another turn.
 */
export async function* runAgent(options: AgentOptions): AsyncGenerator<AgentEvent, void, void> {
  if (options.messages.length === 0) {
    throw new CodeAiError("runAgent requires at least one message.", {
      code: "empty_conversation",
    });
  }

  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw new CodeAiError("maxTurns must be a positive integer.", { code: "invalid_max_turns" });
  }

  const tools = options.tools ?? [];
  const toolMap = indexTools(tools);
  const availableTools = [...toolMap.keys()];
  const permissions = options.permissions ?? readOnlyPermissions;
  const cwd = options.cwd ?? process.cwd();
  const toolDefinitions = tools.map(toToolDefinition);
  let history: Message[] = [...options.messages];
  const contextLimit = options.contextLimit ?? getContextWindow(options.model);
  const compactionKeep = options.compactionKeep ?? DEFAULT_COMPACTION_KEEP_MESSAGES;

  let usageTotal: Usage | undefined;
  let lastInputTokens: number | undefined;
  let lastText = "";
  let lastFinishReason: FinishReason = "stop";

  yield {
    type: "start",
    provider: options.provider.id,
    model: options.model,
    tools: availableTools,
    maxTurns,
  };

  let turn = 0;
  while (true) {
    turn += 1;
    yield { type: "turn_start", turn };

    if (shouldCompact(history, contextLimit, lastInputTokens, compactionKeep)) {
      const compaction = await compactHistory({
        provider: options.provider,
        model: options.model,
        messages: history,
        contextWindow: contextLimit,
        keepMessages: compactionKeep,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });

      if (compaction !== undefined) {
        history = compaction.messages;
        lastInputTokens = compaction.tokensAfter;
        if (compaction.usage !== undefined) {
          usageTotal = addUsage(usageTotal, compaction.usage);
        }
        yield {
          type: "compaction",
          summary: compaction.summary,
          tokensBefore: compaction.tokensBefore,
          tokensAfter: compaction.tokensAfter,
          removedMessages: compaction.removedMessages,
          messages: [...history],
        };
      }
    }

    const completion: CompletionOptions = {
      model: options.model,
      messages: [...history],
      ...(options.system !== undefined ? { system: options.system } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(toolDefinitions.length > 0 ? { tools: toolDefinitions } : {}),
    };

    let turnText = "";
    let providerFinish: FinishReason | undefined;
    const pending = new Map<string, PendingToolCall>();

    for await (const event of options.provider.stream(completion)) {
      switch (event.type) {
        case "text_delta":
          turnText += event.text;
          if (event.text.length > 0) {
            yield { type: "text_delta", text: event.text };
          }
          break;

        case "usage":
          usageTotal = addUsage(usageTotal, event.usage);
          lastInputTokens = event.usage.inputTokens;
          yield { type: "usage", usage: event.usage };
          break;

        case "finish":
          providerFinish = event.reason;
          break;

        case "tool_call_start":
          if (tools.length === 0) throw unexpectedToolCall(options.provider.id);
          if (!pending.has(event.id)) {
            pending.set(event.id, {
              id: event.id,
              name: event.name,
              args: "",
              ended: false,
            });
          }
          break;

        case "tool_call_delta": {
          if (tools.length === 0) throw unexpectedToolCall(options.provider.id);
          const call = pending.get(event.id);
          if (call === undefined) {
            throw new CodeAiError(`Provider sent arguments for unknown tool call '${event.id}'.`, {
              code: "malformed_tool_call",
            });
          }
          if (!call.ended) call.args += event.argsDelta;
          break;
        }

        case "tool_call_end": {
          if (tools.length === 0) throw unexpectedToolCall(options.provider.id);
          const call = pending.get(event.id);
          if (call === undefined) {
            throw new CodeAiError(`Provider ended an unknown tool call '${event.id}'.`, {
              code: "malformed_tool_call",
            });
          }
          if (event.args.length > 0) call.args = event.args;
          if (event.signature !== undefined) call.signature = event.signature;
          call.ended = true;
          break;
        }
      }
    }

    lastText = turnText;
    lastFinishReason = providerFinish ?? "stop";

    const calls = [...pending.values()];
    const incomplete = calls.find((call) => !call.ended);
    if (incomplete !== undefined) {
      throw new CodeAiError(
        `Provider ended before finishing tool call '${incomplete.id}' ('${incomplete.name}').`,
        { code: "malformed_tool_call" },
      );
    }

    if (tools.length > 0 && lastFinishReason === "tool_calls" && calls.length === 0) {
      throw new CodeAiError("Provider finished with tool_calls but emitted no tool calls.", {
        code: "malformed_tool_call",
      });
    }

    const prepared = calls.map((call) => ({
      call,
      parsed: parseToolArguments(call.args),
    }));

    const toolUses: ToolUseBlock[] = prepared.map(({ call, parsed }) => ({
      type: "tool_use",
      id: call.id,
      name: call.name,
      input: parsed.ok ? parsed.value : {},
      ...(call.signature !== undefined ? { signature: call.signature } : {}),
    }));

    const content: ContentBlock[] = [];
    if (turnText.length > 0) content.push({ type: "text", text: turnText });
    content.push(...toolUses);

    const assistantMessage: Message = { role: "assistant", content };
    history.push(assistantMessage);
    yield { type: "assistant_message", message: assistantMessage, turn };

    if (calls.length === 0) {
      yield {
        type: "done",
        text: lastText,
        finishReason: lastFinishReason,
        stopReason: "completed",
        ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
        messages: history,
        turns: turn,
      };
      return;
    }

    const results: ToolResultBlock[] = [];

    for (const { call, parsed } of prepared) {
      yield {
        type: "tool_start",
        id: call.id,
        name: call.name,
        input: parsed.ok ? parsed.value : {},
      };

      const outcome = await executeToolCall({
        call,
        parsed,
        tool: toolMap.get(call.name),
        permissions,
        cwd,
        availableTools,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });

      const isError = outcome.isError;
      yield {
        type: "tool_end",
        id: call.id,
        name: call.name,
        content: outcome.content,
        isError,
      };

      results.push({
        type: "tool_result",
        toolUseId: call.id,
        name: call.name,
        content: outcome.content,
        ...(isError ? { isError: true } : {}),
      });
    }

    const toolResultMessage: Message = { role: "user", content: results };
    history.push(toolResultMessage);
    yield { type: "tool_results", message: toolResultMessage, turn };

    if (turn >= maxTurns) {
      yield {
        type: "done",
        text: lastText,
        finishReason: lastFinishReason,
        stopReason: "max_turns",
        ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
        messages: history,
        turns: turn,
      };
      return;
    }
  }
}

interface ExecuteToolCallOptions {
  call: PendingToolCall;
  parsed: ParsedArguments;
  tool: Tool | undefined;
  permissions: PermissionManager;
  cwd: string;
  availableTools: readonly string[];
  signal?: AbortSignal;
}

async function executeToolCall(
  options: ExecuteToolCallOptions,
): Promise<{ content: string; isError: boolean }> {
  if (!options.parsed.ok) {
    return {
      content: `Invalid arguments for tool '${options.call.name}': ${options.parsed.error}`,
      isError: true,
    };
  }

  if (options.tool === undefined) {
    const available =
      options.availableTools.length > 0 ? options.availableTools.join(", ") : "none";
    return {
      content: `Unknown tool '${options.call.name}'. Available tools: ${available}.`,
      isError: true,
    };
  }

  try {
    const decision = await options.permissions.check({
      toolName: options.tool.name,
      mutating: options.tool.mutating,
      input: options.parsed.value,
      description: options.tool.description,
    });

    if (decision.type === "deny") {
      return { content: `Permission denied: ${decision.reason}`, isError: true };
    }

    const result = await options.tool.execute(options.parsed.value, {
      cwd: options.cwd,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });

    return { content: result.content, isError: result.isError === true };
  } catch (error) {
    if (isAbortError(error)) throw error;
    return {
      content: `Tool '${options.call.name}' failed: ${errorMessage(error)}`,
      isError: true,
    };
  }
}

function indexTools(tools: readonly Tool[]): Map<string, Tool> {
  const map = new Map<string, Tool>();
  for (const tool of tools) {
    if (tool.name.trim().length === 0) {
      throw new CodeAiError("A tool has an empty name.", { code: "invalid_tool" });
    }
    if (map.has(tool.name)) {
      throw new CodeAiError(`Duplicate tool name '${tool.name}'.`, { code: "duplicate_tool" });
    }
    map.set(tool.name, tool);
  }
  return map;
}

function parseToolArguments(raw: string): ParsedArguments {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: {} };

  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function unexpectedToolCall(providerId: string): CodeAiError {
  return new CodeAiError(
    `Provider '${providerId}' returned a tool call, but no tools are configured.`,
    { code: "unexpected_tool_call" },
  );
}

function addUsage(total: Usage | undefined, next: Usage): Usage {
  if (total === undefined) return next;

  const combined: Usage = {
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
  };

  const totalTokens = addOptional(total.totalTokens, next.totalTokens);
  if (totalTokens !== undefined) combined.totalTokens = totalTokens;

  const reasoningTokens = addOptional(total.reasoningTokens, next.reasoningTokens);
  if (reasoningTokens !== undefined) combined.reasoningTokens = reasoningTokens;

  const cachedInputTokens = addOptional(total.cachedInputTokens, next.cachedInputTokens);
  if (cachedInputTokens !== undefined) combined.cachedInputTokens = cachedInputTokens;

  return combined;
}

function addOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}
