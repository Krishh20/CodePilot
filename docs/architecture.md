# Architecture

This document describes the design of `code_ai` as implemented. It is intended
for contributors and for readers who want to understand the agent internals.

## Principles

1. **Provider agnosticism.** The agent speaks one internal message format.
   Adapters translate to and from provider APIs and emit normalized events.
2. **Strict layering.** Dependencies point inward: UI → agent → providers/tools.
   Core types depend on nothing.
3. **One execution layer.** Tool permission checks and tool execution happen in
   one place in the agent loop — never in a UI.
4. **Append-only persistence.** Sessions are written as JSONL records, never
   rewritten in place. Corrupt or truncated records are skipped on load.
5. **Cancellation is a first-class input.** Every provider call and tool
   execution accepts an `AbortSignal`.
6. **No hidden magic.** Explicit event types, explicit permission decisions,
   explicit errors.

## Layers

```text
src/
  types.ts              Core message, usage, stream-event types (no deps)
  context.ts            Token estimation, summary message, safe compaction split
  runtime.ts            Shared config/provider/tools/prompt/session bootstrap

  providers/            Provider adapters + model registry
    types.ts            Provider interface, CompletionOptions, ModelInfo
    index.ts            createProvider(), provider inference and defaults
    models.ts           MODELS, getDefaultModel(), getModelInfo()
    sse.ts              Incremental SSE parser
    http.ts             fetch wrapper, error classification, retries
    gemini.ts           Gemini streaming adapter
    anthropic.ts        Anthropic streaming adapter
    groq.ts             Groq (OpenAI-compatible) adapter
    mock.ts             Scripted offline provider for tests

  agent/                Turn loop, compaction, prompt assembly
    types.ts            AgentOptions, AgentEvent, stop reasons
    loop.ts             runAgent(): tool-call loop, usage totals, turn budget
    compaction.ts       compactHistory(), transcript rendering for summaries
  tools/                Read/write/edit/search/bash/git tools + registry
    types.ts            Tool contract, ToolContext, ToolResult
    input.ts            Shared argument validation helpers
    fs.ts               Filesystem error formatting
    paths.ts            Working-directory confinement, including new files
    glob.ts             Small glob matcher for find/grep filters
    walk.ts             Symlink-safe, hidden-aware directory walker
    read.ts             Paged, line-numbered file reader
    write.ts            Full-file writer with parent creation
    edit.ts             Exact-text replacement with ambiguity checks
    ls.ts               One-directory listing
    find.ts             Recursive glob search
    grep.ts             Regex text search with caps and binary skipping
    bash.ts             Shell execution with timeout and output cap
    git.ts              Read-only status/log/diff tools
    index.ts            createDefaultTools(), registry exports
  permissions/          Permission policy, prompt abstraction, session grants
    types.ts            PermissionManager, requests, decisions, prompter interface
    policy.ts           CLI/global/project grants with precedence guards
    session.ts          Prompt-backed manager with per-tool session grants
    print.ts            Non-interactive allow-read/deny-write policy
    index.ts            Factory exports and read-only fallback
  config/               Settings discovery, validation, precedence
    types.ts            Settings, ResolvedConfig, ConfigFiles
    settings.ts         Strict JSON validation, merging, file reads
    env.ts              `.env` parser and environment-variable settings
    index.ts            loadConfig(): global → project → env resolution
  prompt/
    system.ts           Built-in system prompt plus custom instructions
  session/              Append-only JSONL store and session manager
    types.ts            SessionInfo, SessionEntry, LoadedSession
    store.ts            Create, append, load, list, latest, ID validation
    sanitize.ts         Repairs interrupted tool calls on replay
    index.ts            Store and type exports
  modes/                Print and REPL entry points; shared slash commands
    print.ts            stdout streaming, exit-code mapping, session callback
    commands.ts         Shared slash-command parsing and reports
    repl.ts             Turn-based REPL, console IO, permission prompter
  tui/                  Ink components and TUI runtime
    state.ts            Pure reducer for transcript, input, status, usage
    permission.ts       Async PermissionPrompter ↔ modal bridge
    app.tsx             Transcript, input handling, streaming, permission modal
    run.tsx             TTY guard and Ink mount lifecycle
  cli/                  Argument parsing and usage text
    args.ts             parseArgs(), CliOptions, UsageError
```

## Core message format

```ts
type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown; signature?: string }
  | { type: "tool_result"; toolUseId: string; content: string; isError?: boolean; name?: string };

interface Message {
  role: "user" | "assistant";
  content: ContentBlock[];
}
```

Tool calls and results are content blocks, not separate message roles. This maps
cleanly to Anthropic and Gemini, and can be flattened for OpenAI-style APIs.
Images and attachments are intentionally out of scope for now; the union is
extensible.

## Streaming contract

Adapters yield `StreamEvent`s:

```ts
type StreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; id: string; argsDelta: string }
  | { type: "tool_call_end"; id: string; args: string; signature?: string }
  | { type: "usage"; usage: Usage }
  | { type: "finish"; reason: "stop" | "tool_calls" | "length" | "error" };
```

The tool-enabled loop forwards text deltas immediately but never parses tool
arguments before `tool_call_end`. This makes partial JSON harmless.

## Tool catalogue

The default registry contains ten tools. Only `write`, `edit`, and `bash` are
mutating; everything else is read-only and runs without approval.

| Tool | Mutating | Notes |
| --- | --- | --- |
| `read` | No | UTF-8 text, numbered lines, `offset`/`limit`, 512 KiB cap. |
| `write` | Yes | Full-file replacement, creates parent directories. |
| `edit` | Yes | Exact text replacement; unique match unless `replaceAll`. |
| `ls` | No | One directory, directories first, hidden entries included. |
| `find` | No | Glob search, hidden entries and symlinks skipped by default. |
| `grep` | No | JavaScript regex, `include` glob, binary and size guards. |
| `bash` | Yes | Shell in the working directory, timeout and output cap. |
| `git_status` | No | `git status --short --branch`. |
| `git_log` | No | One-line log, `count` from 1 to 100. |
| `git_diff` | No | Unstaged or staged diff, optional path filter. |

Filesystem confinement is shared by all file tools. Existing paths are resolved
with `realpath`; for a new file, `resolveForWrite()` resolves the nearest existing
ancestor first. This blocks requests that lexically traverse outside the root and
parents that are symlinks to an outside directory. `find` and `grep` walk without
following symlinks, so they cannot loop or escape through a link.

Search tools use bounded output: `find` and `grep` default to 200 results (5000
maximum), `grep` skips binary files and files over 2 MiB, and long lines are
truncated in results. Git tools run with no shell, pager, prompts, or optional
locks; output is capped at 512 KiB and commands time out after 30 seconds.

## Agent loop

`runAgent()` is an async generator over normalized `AgentEvent`s:

```ts
type AgentEvent =
  | { type: "start"; provider: ProviderId; model: string; tools: readonly string[]; maxTurns: number }
  | { type: "turn_start"; turn: number }
  | { type: "compaction"; summary: string; tokensBefore: number; tokensAfter: number;
      removedMessages: number; messages: readonly Message[] }
  | { type: "text_delta"; text: string }
  | { type: "usage"; usage: Usage }
  | { type: "assistant_message"; message: Message; turn: number }
  | { type: "tool_start"; id: string; name: string; input: unknown }
  | { type: "tool_end"; id: string; name: string; content: string; isError: boolean }
  | { type: "tool_results"; message: Message; turn: number }
  | { type: "done"; text: string; finishReason: FinishReason; stopReason: "completed" | "max_turns";
      usage?: Usage; messages: readonly Message[]; turns: number };
```

Loop behaviour:

- The loop keeps a private, append-only copy of the supplied history and sends a
  snapshot to each provider call.
- Provider `text_delta`s are emitted immediately and accumulated into one text
  block on the completed assistant message.
- Tool calls are assembled per ID; arguments are concatenated from deltas and
  replaced by the final arguments on `tool_call_end`. Arguments are parsed only
  after assembly. Malformed JSON, unknown tools, and incomplete calls become
  error tool results rather than crashing the run.
- Multiple calls in one turn execute sequentially in stream order. Each call goes
  through exactly one permission check in the execution layer, then runs with the
  working directory and abort signal.
- A denied call, an invalid-argument call, an unknown tool, or a thrown tool error
  is recorded as `isError: true`; the model gets another turn to react.
- All tool results are appended as one `user` message containing `tool_result`
  blocks, then the loop emits `tool_results` and calls the provider again. Print
  mode uses that event to persist the message alongside assistant messages.
- `done.usage` sums usage across every provider call in the run; `done.text` is
  the final assistant turn's text.
- `done.stopReason` is `completed` when the model stops without pending calls, or
  `max_turns` when the budget (default 20) is exhausted.
- Provider errors and aborts propagate unchanged. The loop does not swallow them.

Print mode consumes these events. It writes text to stdout and tool activity to
stderr so replies stay pipeable. Failures map to exit codes: `0` success,
`1` unexpected or turn limit, `2` usage or provider failure, `130` interrupted.
Print mode installs a SIGINT handler that aborts the in-flight request or tool,
then restores the previous handler state when the run ends.

## Interactive modes

`createAgentRuntime()` is the single bootstrap shared by print, REPL, and TUI. It
resolves config, selects the provider and model, builds the tool registry and
system prompt, and loads or creates the session. Modes decide how to render events
and which permission manager to use; provider and tool logic stay independent of
the UI.

### REPL

`runRepl()` is turn-based. Each non-command line calls the same `runPrint()` used
by non-interactive mode, with accumulated history and a session callback. It keeps
one `SessionPermissionManager` alive so `allow_session` grants survive between
turns, and repairs an interrupted tool-call tail before the next turn. Slash
commands come from `modes/commands.ts`:

| Command | Behaviour |
| --- | --- |
| `/help` | List commands. |
| `/session` | Show the active id, directory, provider/model, message count, and file. |
| `/new` | Create a fresh session, clear history, and revoke session grants. |
| `/tools` | List tool names with read-only/mutating markers. |
| `/permissions` | List current session grants. |
| `/exit`, `/quit` | Leave the REPL. |

Console IO wraps one `readline/promises` interface. Everything it awaits is passed an
`AbortSignal`, because closing a readline interface does not settle a pending
`question()`. Ctrl+C aborts the active turn, or cancels the idle prompt so the REPL
can leave; a cancelled turn also releases a pending permission question.
`setSignal()` swaps in the current turn's signal, and `cancelRead()` releases the
idle prompt.

### Ink TUI

`--tui` mounts `TuiApp` with Ink. The UI is deliberately a consumer, not an
executor:

- `tui/state.ts` is a pure reducer over transcript entries (`user`, streaming
  `assistant`, `tool`, `info`), input text, status, turns, and usage. It is tested
  without rendering.
- `tui/permission.ts` implements `PermissionPrompter` as an async broker. The agent
  awaits `ask()`; the broker publishes a pending request through a snapshot that
  React reads with `useSyncExternalStore`; a keypress resolves `allow`,
  `allow_session`, or `deny`.
- `tui/app.tsx` consumes `runAgent()` directly. Text deltas append to the active
  assistant entry, tool starts/ends update one tool row, and completed messages are
  appended to the session. `/new` uses the same command module as the REPL.
- `tui/run.tsx` rejects non-TTY stdin/stdout with a `CodeAiError` (exit code `2`)
  before Ink can render, then waits for `waitUntilExit()`. Ctrl+C is handled by the
  app so it can cancel a run or permission request before leaving.

Both interactive modes create a session automatically. Print mode remains opt-in
via `--session` or `--continue`.

## Provider adapters

### Gemini

The adapter targets the stateless `models/{model}:streamGenerateContent?alt=sse`
API. The newer Interactions API manages conversation state server-side with
`previous_interaction_id`; using it would couple session resume and compaction to
remote IDs and TTLs, so it is intentionally not used.

Mapping rules:

- `system` → `systemInstruction.parts[0].text`.
- Internal messages → `contents` with roles `user` / `model`; consecutive
  same-role messages are merged.
- `tool_use` → `functionCall` (with `id`), and `tool_result` →
  `functionResponse` (`{ result }` or `{ error }`, correlated by name and ID).
- Tool result blocks persist the tool name so the conversion never has to guess.
- Gemini 4 and 3.6+ ignore sampling parameters, so `temperature` is omitted for
  those models. `maxOutputTokens` is clamped to the model's output limit.
- Tool schemas are reduced to Gemini's supported JSON Schema subset
  (`additionalProperties`, `$schema`, `$defs`, `default`, `const`, etc. removed;
  empty objects get `properties: {}`).
- Missing function-call IDs are synthesized. Duplicate IDs within one stream are
  ignored. Complete arguments are emitted as one delta and one end event because
  the classic API delivers whole `functionCall.args` objects.
- `thoughtSignature` is preserved on `ToolUseBlock.signature` and re-emitted on
  the next request, avoiding `MISSING_THOUGHT_SIGNATURE` failures on Gemini 3+.
- Usage maps `promptTokenCount → inputTokens`,
  `candidatesTokenCount + thoughtsTokenCount → outputTokens`, with total,
  reasoning, and cached counts preserved.
- Finish reasons map to `stop`, `length`, `tool_calls`, or a classified
  `ProviderError` for safety, malformed calls, and missing signatures.

Errors are normalized once in `providers/http.ts` and classified as
authentication (401/403), not found (404), rate limit (429), server (5xx),
network, timeout, malformed SSE, blocked prompt, or empty response.

### Anthropic

The adapter streams `POST {base}/v1/messages` with `stream: true`, an `x-api-key`
header, and `anthropic-version` (default `2023-06-01`). Conversation state stays
local, like Gemini.

Mapping rules:

- `system` → the top-level `system` string.
- Internal messages → `messages` with `user` / `assistant` roles; consecutive
  same-role messages are merged because Anthropic requires alternating turns.
- `tool_use` → a `tool_use` content block; `tool_result` → a `tool_result` block
  (`is_error` when the tool failed), both in their original message position.
- Tools become `{ name, description, input_schema }`; the schema is sanitized
  (`$schema`, `$defs`, `default`, `const`, etc. removed; empty objects get
  `properties: {}`).
- `max_tokens` is required by the API. It defaults to a bounded 8K and is clamped
  to the catalogue limit; `temperature` is validated to 0–2.
- Streaming maps `content_block_start` of type `tool_use` to `tool_call_start`,
  `input_json_delta.partial_json` to `tool_call_delta`, and
  `content_block_stop` to `tool_call_end`. A truncated stream still closes pending
  calls so the loop validates partial arguments rather than hanging.
- Usage combines `input_tokens + cache_read + cache_creation` into `inputTokens`,
  reports `cache_read` as `cachedInputTokens`, and takes `output_tokens` from
  `message_delta`.
- `stop_reason: max_tokens` maps to `length`; `refusal` throws; in-stream `error`
  events (for example `overloaded_error` or `rate_limit_error`) throw classified,
  retryable `ProviderError`s.

### Groq

The adapter targets the OpenAI-compatible `POST {base}/chat/completions` endpoint
with `stream: true` and `stream_options: { include_usage: true }`. The default base
is `https://api.groq.com/openai/v1`.

Mapping rules:

- `system` → a leading `role: "system"` message.
- Assistant text plus each `tool_use` become one assistant message with
  `tool_calls` (`{ id, type: "function", function: { name, arguments } }`), where
  `arguments` is serialized JSON.
- Each `tool_result` becomes a separate `role: "tool"` message keyed by
  `tool_call_id`; text in the same internal message follows as a `user` message.
- Tool schemas are normalized to object schemas (`properties: {}` for empty
  objects); `max_tokens` is omitted unless requested and is clamped to the model
  limit.
- Streaming maps `delta.content` to `text_delta`, `delta.tool_calls` deltas to
  `tool_call_start`/`tool_call_delta` (synthesizing an ID when the API omits one),
  and closes calls when the stream ends.
- Usage arrives in the final chunk (usually with empty `choices`) and is emitted
  once before `finish`; `prompt_tokens_details.cached_tokens` maps to
  `cachedInputTokens`.
- `finish_reason: length` maps to `length`; `content_filter` throws; in-stream
  error objects (rate limits, server errors) throw retryable `ProviderError`s.

### Registry and environment

`createProvider()` resolves the provider in this order: explicit option,
`CODE_AI_PROVIDER`, model-prefix inference (`claude*` → Anthropic,
`llama*`/`openai/*`/other OpenAI-style families → Groq, `gemini*` → Gemini,
`mock*` → mock), then the default model's provider. The catalogue lookup wins over
prefix inference.

Keys and base URLs come from an injectable `env`, so tests and embedders do not
depend on `process.env`. Only the selected provider's key is required:
`GEMINI_API_KEY` (or `GOOGLE_API_KEY`), `ANTHROPIC_API_KEY`, `GROQ_API_KEY`. Base
overrides are `CODE_AI_GEMINI_BASE_URL`, `CODE_AI_ANTHROPIC_BASE_URL`, and
`CODE_AI_GROQ_BASE_URL`. Missing keys fail fast with a provider-specific message
and never fall through to another provider.

## Turn loop

Turn flow:

```text
validate history and turn budget
emit start
  └─ while true:
       turn += 1; emit turn_start
       provider.stream(snapshot(history), tools)
         ├─ text_delta → emit, accumulate
         ├─ usage → accumulate and emit
         └─ tool_call_* → assemble by ID
       append assistant message; emit assistant_message
       if no tool calls:
         emit done(completed); return
       for each tool call in stream order:
         parse arguments → error result on failure
         unknown tool → error result
         permission check → deny → error result
         execute with cwd + abort signal
         emit tool_start/tool_end
       append one user message of tool_result blocks
       if turn >= maxTurns:
         emit done(max_turns); return
```

Multiple tool calls in one turn execute sequentially for deterministic permission
handling and output ordering. Tool results are correlated by ID and also carry the
tool name so provider adapters never have to guess.

## Permissions

A single `PermissionManager` is consulted by the execution layer in the agent loop:

- `read`, `ls`, `find`, `grep`, `git_status`, `git_log`, and `git_diff` are
  read-only (`mutating: false`) and run without a prompt.
- `write`, `edit`, and `bash` are mutating (`mutating: true`) and require a
  decision before they run.
- A decision is `allow` or `deny`; `deny` becomes an `isError: true` tool result
  with the reason. When no manager is supplied, `readOnlyPermissions` is the safe
  fallback.

### Static policy

`PermissionPolicy` combines static grants:

```ts
interface PermissionGrant {
  source: "cli" | "global" | "project";
  tool: string; // exact name or "*"
  decision: "allow" | "deny";
}
```

Precedence is **CLI → global → project**. Within one source, an exact tool name
beats `"*"`, and declaration order resolves conflicts. Read-only tools are always
allowed. Project grants are deliberately asymmetric: a project may deny a tool,
but a project `allow` is ignored, so a cloned repository cannot authorize its own
writes or shell commands. A custom fallback handles mutating calls with no
matching grant; the default is deny.

`PrintPermissionManager` is a policy with a CLI `allow` wildcard when `--yolo` is
set and a deny fallback otherwise. Print mode therefore stays fully
non-interactive.

### Interactive prompts and session grants

`SessionPermissionManager` layers a `PermissionPrompter` over an optional static
policy:

```ts
type PermissionPromptDecision =
  | { type: "allow" }
  | { type: "allow_session" }
  | { type: "deny"; reason?: string };
```

- Read-only calls are allowed immediately.
- Static policy decisions, when present, bypass the prompt.
- `allow` applies to the current call only.
- `allow_session` records the tool name for the rest of the process.
- `deny` becomes an error result, using the prompt's reason when provided.
- `clearSessionGrants()` revokes session approvals; grants are never persisted.
- The prompt receives the tool name, mutating flag, parsed input, and description,
  so a REPL or TUI can render a useful question without depending on tool internals.

The prompter is an interface, not a UI. Print mode does not use it. The REPL
supplies a console prompter and the TUI supplies `PermissionBroker`, which turns
the callback into a React-visible modal request.

### Filesystem boundary

The filesystem sandbox resolves the nearest existing ancestor and compares real
paths, case-insensitively on Windows. `read`, `write`, and `edit` use it to stay
inside the working directory; `write` specifically checks the nearest existing
ancestor so a symlinked parent cannot escape. `find` and `grep` do not follow
symlinks. Bash cannot be sandboxed this way; its approval gate is the security
boundary, and `--yolo` should be used deliberately. Git tools are read-only and
run with fixed arguments, no shell, and prompts disabled.

## Configuration

`loadConfig()` resolves one immutable configuration before providers or tools are
created:

1. Global settings at `~/.code_ai/settings.json`
2. Project settings at `<cwd>/.code_ai/settings.json`
3. Environment variables, including a project `.env`

Later layers win field by field. `.env` is applied to the environment only for
keys that are not already set, so the shell always wins. The parser supports
`KEY=value`, optional `export`, `#` comments, and single- or double-quoted values
(with `\n`, `\r`, `\t`, and `\"` escapes in double quotes); it performs no
variable expansion and skips malformed lines. Settings are validated strictly:
unknown keys, wrong types, unknown providers, non-positive token/turn limits, and
temperatures outside `0..2` fail with exit code `2`.

```ts
interface Settings {
  provider?: ProviderId;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  maxTurns?: number;
  contextLimit?: number;
  systemPrompt?: string;
  permissions?: { allow?: string[]; deny?: string[] };
}
```

`CODE_AI_PROVIDER`, `CODE_AI_MODEL`, `CODE_AI_MAX_TOKENS`,
`CODE_AI_TEMPERATURE`, `CODE_AI_MAX_TURNS`, `CODE_AI_CONTEXT_LIMIT`,
`CODE_AI_SYSTEM_PROMPT`, and `CODE_AI_HOME` are the supported environment
overrides. Relative `CODE_AI_HOME` paths resolve against the working directory and
`~` expands to the OS home directory.

Permission grants are built per source. Global `allow` and `deny` entries become
`global` grants; project entries become `project` grants but only `deny` survives.
The CLI `--yolo` flag adds a `cli` wildcard allow. Static policy precedence then
resolves the result, so project settings can restrict tools but cannot grant them.

### System prompt

`buildSystemPrompt()` assembles one deterministic prompt per run from the working
directory, platform, date, available tool names and descriptions, and the
`systemPrompt` setting. Built-in rules tell the model to inspect before editing,
keep changes focused, verify with tools, never claim unperformed work, and summarize
at the end. The prompt is passed through `runAgent()` to every provider call.

## Sessions

Sessions live at `$CODE_AI_HOME/sessions/<id>.jsonl` (default `~/.code_ai`).
Each line is one record:

```ts
type SessionEntry =
  | { type: "session_info"; id; cwd; provider; model; createdAt }
  | { type: "message"; message: Message; ts: string }
  | {
      type: "compaction";
      summary: string;
      tokensBefore: number;
      tokensAfter: number;
      retained?: Message[];
      ts: string;
    };
```

`SessionStore` creates a session with a `session_info` line, appends one complete
JSON line per message, and never rewrites earlier records. Compaction entries are
written with `appendCompaction()`. IDs are restricted to letters, digits, `.`, `_`,
and `-` so a session id cannot escape the sessions directory. `list()` returns
readable sessions newest first; `latest(cwd)` filters by working directory.

Loading replays entries in order. A compaction record replaces all messages
loaded so far with a single `[Previous conversation summary]: ...` message and
then replays its `retained` tail verbatim, so a resumed conversation matches the
compacted in-memory history exactly. Later messages append normally. Malformed
lines and truncated final lines are skipped with a warning. `sanitizeMessages()`
then repairs a partially written run: orphaned tool results are dropped, and a
dangling assistant `tool_use` is removed while its text is kept.

Print mode opts into persistence with `--session <id>` (resume or create) or
`--continue` (newest session in this directory). It records the user prompt, each
`assistant_message`, and each `tool_results` message through `onMessage`. Without
either flag the run is ephemeral. Session ids are printed to stderr as
`[session] <id>`.

REPL and TUI modes always use a session. `createAgentRuntime({autoSession: true})`
creates one when no flag is supplied; interactive turns append each user,
assistant, and tool-result message as it is produced. `/new` creates another file.
Generated ids are timestamp plus random suffix, restricted to the same safe
character set as explicit ids (no colons, slashes, or spaces).

## Compaction

Long conversations are compacted inside `runAgent()` before each provider turn.
The runtime resolves the effective context window as CLI `--context-limit` →
`contextLimit` / `CODE_AI_CONTEXT_LIMIT` → model catalogue (`128_000` fallback for
unknown ids).

- Estimate tokens as `chars / 3.7` plus four tokens of per-message overhead, and
  use the larger of that estimate and the last provider-reported input count.
- Trigger at 75% of the context window, but only when there are more messages than
  the retained tail plus one; `contextLimit <= 0` disables compaction.
- Keep the last six messages (`compactionKeep` overrides). `findSafeSplit()` moves
  the boundary earlier if the tail would start with a tool result whose call was
  summarized away, keeping the next request provider-valid.
- Render the older portion as a plain-text transcript with per-block caps. The
  transcript is bounded to roughly half the context window; oldest messages are
  dropped first with an explicit omission notice, and a single oversized message
  keeps its tail.
- Summarize with the same provider, capped at 500 output tokens. The summary is
  stored as a user message prefixed `[Previous conversation summary]:`.
- Skip compaction when the summarizer fails, returns empty text, or the summary
  would not reduce the estimated token count. Cancellation is never swallowed.
- `AgentEvent` gains `{ type: "compaction", summary, tokensBefore, tokensAfter,
  removedMessages, messages }`, where `messages` is a snapshot of the new history.
  Summarizer usage is added to the run total but is not emitted as a `usage`
  event.
- Print mode logs `[compaction] summarized …` to stderr; REPL and TUI replace
  their in-memory history and show a status line. Every mode persists a compaction
  record with the retained tail when a session is active.

## Testing strategy

- Unit tests use Node's built-in test runner via `tsx`.
- Provider adapters are tested against recorded SSE fixtures; the mock provider
  drives agent integration tests without network access.
- Agent-loop tests cover text streaming, completion options, aborts, provider
  failures, tool-call assembly, sequential execution, permission denials, unknown
  tools, invalid arguments, usage totals, and the turn budget.
- Permission tests cover source precedence, exact-vs-wildcard matching,
  project-allow rejection, project denials, prompt decisions, session grants,
  grant scoping, clearing, and async prompters.
- Config tests cover strict validation, layer precedence, `.env` parsing and
  non-overriding behavior, environment overrides, permission filtering, and
  `CODE_AI_HOME` expansion.
- Session tests cover create/append/load round-trips, idempotent creation, unsafe
  ids, malformed and truncated lines, compaction replay including retained tails,
  interrupted tool-call repair, listing, filtering, and missing sessions.
- Compaction tests cover token estimation, summary message shape, safe splits
  around tool results, threshold triggering, summarizer failure, empty and
  non-shrinking summaries, abort propagation, transcript caps, event snapshots,
  and persistence through print, REPL, and TUI callbacks.
- Prompt tests cover environment details, date stability, tool listing, custom
  instructions, and the empty-tool case.
- CLI tests call `main()` with captured IO, covering argument parsing, exit codes,
  newline handling, tool logging, `--yolo`, session creation/resume, `--continue`,
  config and `.env` loading, and missing-key errors without spawning a child
  process.
- Tool tests use temporary directories, throwaway script files, and temporary
  Git repositories, covering path confinement, new-file resolution, editing,
  glob matching, grep filtering, binary skipping, timeouts, output caps, and abort
  handling.
- Default-registry tests assert every tool name is unique and that only `write`,
  `edit`, and `bash` are marked mutating.
- REPL tests inject scripted IO, covering prompt loops, history reuse, session
  persistence, `/new`, reports, permission answers, and interrupt handling.
- TUI tests render the real Ink component headlessly with `ink-testing-library`,
  covering streamed replies, typed slash commands, compaction notices, and the
  permission modal. The transcript reducer and permission broker are tested
  directly as pure units.
- `main()` tests cover interactive/print dispatch, auto-session behaviour, and
  non-TTY rejection for `--tui`, using injected REPL IO and TUI streams.
- A `smoke` script exercises a real provider when an API key is present.

Biome is pinned to `2.5.15` because newer 2.6.x binaries are blocked by an
Application Control policy on the development machine. The configuration is
forward-compatible; bump the pin on unrestricted systems.
