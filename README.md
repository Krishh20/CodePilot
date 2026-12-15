# code_ai

A modular, provider-agnostic AI coding agent for the terminal, built with TypeScript.

> **Status: Phase 9 (Anthropic + Groq).** `code_ai "prompt"` can read,
> write, and edit files; list, find, and grep the workspace; run shell commands;
> inspect Git state; and iterate until the model stops. Long conversations are
> compacted automatically: older turns are summarized once the context reaches 75%
> of the window, while recent messages stay verbatim. Run with no prompt in a
> terminal for a persistent REPL, or with `--tui` for the Ink interface. Settings
> come from global, project, and environment layers; the agent has a built-in
> system prompt; and conversations can be resumed from append-only JSONL sessions.
> Mutating tools prompt in interactive modes and stay denied in print mode unless
> `--yolo` or a global settings grant allows them. Four providers are available —
> Gemini, Anthropic, Groq, and an offline mock — behind one normalized streaming
> interface. Use `--provider mock` for a fully offline check.

## Requirements

- Node.js **>= 22** (developed on Node 24)
- npm 10+
- Optional: git, for the Git tools
- An API key for one supported provider — or use the offline `mock` provider

## Quick start

```sh
npm install
npm run check
npm run dev -- --help

# Offline reply (no key needed)
npm run dev -- --provider mock "write a haiku about TypeScript"

# Live reply (PowerShell)
$env:GEMINI_API_KEY="your-key"; npm run dev -- "write a haiku about TypeScript"
$env:ANTHROPIC_API_KEY="your-key"; npm run dev -- --provider anthropic "write a haiku"
$env:GROQ_API_KEY="your-key"; npm run dev -- --provider groq "write a haiku"

# Live agent with tools (mutating tools need --yolo in print mode)
$env:GEMINI_API_KEY="your-key"; npm run dev -- --yolo "read README.md, search for TODO, and check git status"

# Offline provider smoke test (no key needed)
$env:CODE_AI_PROVIDER="mock"; npm run smoke

# Interactive REPL (creates a session automatically)
npm run dev -- --provider mock

# Ink terminal UI (requires a real terminal)
npm run dev -- --provider mock --tui

# Offline agent with a persisted session
npm run dev -- --provider mock --session demo "first message"
npm run dev -- --provider mock --session demo "follow-up"

# Live provider smoke test (PowerShell)
$env:GEMINI_API_KEY="your-key"; npm run smoke
$env:ANTHROPIC_API_KEY="your-key"; $env:CODE_AI_PROVIDER="anthropic"; npm run smoke
$env:GROQ_API_KEY="your-key"; $env:CODE_AI_PROVIDER="groq"; npm run smoke
```

Configuration loads from `~/.code_ai/settings.json`, `<project>/.code_ai/settings.json`,
environment variables, and a project `.env` (existing shell variables win). API
keys are read from the environment and never written to disk.

## Usage

```sh
code_ai [options] [prompt...]    # print mode
code_ai [options]                # REPL when stdin/stdout are TTYs
code_ai --tui [prompt...]        # Ink terminal UI
```

- The prompt is every positional argument joined with spaces, so
  `code_ai write a haiku` and `code_ai "write a haiku"` are equivalent.
- With no prompt in an interactive terminal, `code_ai` starts a REPL. Each line is
  one agent turn; `/help`, `/session`, `/new`, `/tools`, `/permissions`, and
  `/exit` are built in. Ctrl+C cancels the current turn, or leaves the REPL when
  idle.
- `--tui` mounts the Ink UI with a streaming transcript, tool activity, input
  line, and an inline permission modal. Press `y` to allow once, `a` to allow that
  tool for the session, or `n`/Escape to deny.
- `-m, --model <id>` selects a model; `--provider <id>` selects `gemini`,
  `anthropic`, `groq`, or `mock`. When omitted, the provider comes from
  `CODE_AI_PROVIDER`, then the model prefix (`claude…` is Anthropic, `llama…` and
  `openai/…` are Groq), then the default model's provider.
- `--context-limit <tokens>` overrides the effective context window used to decide
  when to compact. By default it comes from `contextLimit` in settings or
  `CODE_AI_CONTEXT_LIMIT`, then from the model catalogue.
- `-s, --session <id>` resumes a session (or creates it), and `-c, --continue`
  resumes the newest session in this directory. REPL and TUI modes create a
  session automatically when neither flag is supplied.
- The reply streams to stdout in print mode. Usage counts and tool activity stay
  off stdout so output remains pipeable; tool starts, completions, and errors go
  to stderr.
- A built-in system prompt describes the working directory, platform, available
  tools, and operating rules. `systemPrompt` from settings is appended to it.
- Ten tools are available: `read`, `write`, `edit`, `ls`, `find`, `grep`, `bash`,
  `git_status`, `git_log`, and `git_diff`.
- Read-only tools run automatically. In print mode, mutating tools (`write`,
  `edit`, `bash`) are denied unless `--yolo` is passed. In REPL and TUI modes they
  ask first; `--yolo` skips the prompt.
- The loop runs at most 20 provider turns, including tool-result follow-ups.
  Exhausting the budget prints a warning to stderr and exits `1`.
- `--` ends option parsing, which is useful for prompts that begin with `-`.
- Exit codes: `0` success, `1` unexpected failure or turn limit, `2` usage or
  provider failure (including `--tui` without a TTY), `130` interrupted (Ctrl+C
  aborts the request or tool).

## Tools

| Tool | Mutating | Purpose |
| --- | --- | --- |
| `read` | No | Read a UTF-8 file with numbered lines; paged with `offset`/`limit`. |
| `write` | Yes | Create or replace a complete file, creating parent directories. |
| `edit` | Yes | Replace exact text; requires a unique match unless `replaceAll` is set. |
| `ls` | No | List one directory, including hidden entries. |
| `find` | No | Recursively match files/directories with a small glob dialect. |
| `grep` | No | Search text files with a JavaScript regular expression. |
| `bash` | Yes | Run a shell command in the working directory. |
| `git_status` | No | Show the branch and short working-tree status. |
| `git_log` | No | Show recent commits in one-line format. |
| `git_diff` | No | Show unstaged or staged changes, optionally for one path. |

File tools stay inside the working directory. `write` also checks the nearest
existing ancestor, so a symlinked parent cannot escape the workspace. Limits:
`read` returns at most 2000 lines by default (5000 maximum) and 512 KiB; `bash`
defaults to a 120-second timeout (600-second maximum) and 512 KiB of output;
`find` and `grep` default to 200 results (5000 maximum); `grep` skips binary files
and files larger than 2 MiB; Git commands cap output at 512 KiB and time out after
30 seconds. Git tools require `git` on `PATH`.

## Permissions

- Read-only tools run automatically. Mutating tools (`write`, `edit`, `bash`) need
  approval.
- Print mode is non-interactive: mutations are denied unless `--yolo` is passed.
- Static grants use explicit precedence: **CLI → global settings → project
  settings**. A project grant can never authorize a mutating tool; project denials
  are still honored. Granted and denied decisions bypass prompting.
- The session manager asks a UI-independent prompter for `allow`,
  `allow_session`, or `deny`. `allow_session` grants that one tool name for the
  rest of the process; `/new` and `clearSessionGrants()` revoke them.
- REPL prompts use `y`/`a`/`n`. The TUI shows the same request in a modal. Print
  mode remains non-interactive and never prompts.
- Mutating tool input is shown before approval, and denials become normal error
  tool results so the model can adapt instead of crashing the turn.

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev -- <args>` | Run the CLI from source with `tsx` |
| `npm run build` | Type-check and compile to `dist/` |
| `npm start -- <args>` | Run the compiled CLI |
| `npm run typecheck` | Strict TypeScript check, no emit |
| `npm run lint` | Biome lint + format check |
| `npm run lint:fix` | Apply safe Biome fixes |
| `npm run format` | Format with Biome |
| `npm run check` | Typecheck + Biome |
| `npm test` | Run all offline unit tests |
| `npm run test:providers` | Run provider tests only |
| `npm run smoke` | Stream one real (or mock) completion |

> **Tooling note:** Biome is pinned to 2.5.15 because newer 2.6.x binaries are
> blocked by an Application Control policy on the development machine. The
> configuration is forward-compatible; bump the pin on unrestricted systems.

## Providers and models

| Provider | Status | Models |
| --- | --- | --- |
| `gemini` | ✅ Phase 1 | `gemini-4-hydrogen` (default), `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite` |
| `anthropic` | ✅ Phase 9 | `claude-sonnet-4-5` (default), `claude-opus-4-1`, `claude-haiku-4-5` |
| `groq` | ✅ Phase 9 | `llama-3.3-70b-versatile` (default), `llama-3.1-8b-instant`, `openai/gpt-oss-120b` |
| `mock` | ✅ Phase 1 | `mock-echo` (deterministic offline echo) |

Every adapter implements the same streaming `Provider` interface. Keys come from
`GEMINI_API_KEY`/`GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`, and `GROQ_API_KEY`; only
the selected provider's key is required. Base URLs can be redirected with
`CODE_AI_GEMINI_BASE_URL`, `CODE_AI_ANTHROPIC_BASE_URL`, and
`CODE_AI_GROQ_BASE_URL` for proxies and gateways.

The Gemini adapter uses the stateless `models/{model}:streamGenerateContent?alt=sse`
endpoint. This keeps history, session resume, and compaction under the agent's
control; the newer server-side Interactions API would require persisting remote
interaction IDs and would not survive session replay.

Gemini 4 and 3.6+ ignore sampling parameters, so `temperature` is omitted for
those models. Tool schemas are sanitized to Gemini's supported JSON Schema subset,
missing tool-call IDs are synthesized, and thought signatures are preserved on
tool calls for the next turn. Provider errors are normalized (401/403/404/429/5xx,
network, malformed SSE) into actionable messages.

The Anthropic adapter streams `POST /v1/messages` with `x-api-key` and
`anthropic-version` headers. System prompts map to the top-level `system` field,
tool calls become `tool_use` blocks, and results become `tool_result` blocks in
user messages; same-role messages merge. `max_tokens` defaults to a bounded 8K and
is clamped to the model limit. Input usage includes cache reads and cache
creation, with `cachedInputTokens` reported separately; `stop_reason: refusal`
surfaces as an error.

The Groq adapter targets the OpenAI-compatible `POST /chat/completions` endpoint
with `stream_options.include_usage`. Internal tool history is flattened into
assistant `tool_calls` plus separate `role: "tool"` messages, and tool schemas are
normalized to object schemas. Usage arrives in a final chunk before the finish
event, and `content_filter` finishes are reported as errors.

## Configuration

Configuration precedence is:

1. Global settings — `~/.code_ai/settings.json`
2. Project settings — `<project>/.code_ai/settings.json`
3. Environment variables — including a project `.env` (existing shell variables win)

Later layers override earlier ones field by field. A complete settings file looks
like this:

```json
{
  "provider": "gemini",
  "model": "gemini-4-hydrogen",
  "maxTokens": 8192,
  "temperature": 0.2,
  "maxTurns": 20,
  "contextLimit": 128000,
  "systemPrompt": "Follow the repository conventions.",
  "permissions": {
    "allow": ["bash"],
    "deny": ["write"]
  }
}
```

Unknown keys and invalid values are rejected with exit code `2` rather than being
ignored. `.env` supports `KEY=value`, `export KEY=value`, comments, and quoted
values; it never overrides variables already present in the shell. Relative
`CODE_AI_HOME` values resolve against the working directory, `~` expands to the
home directory, and the default is `~/.code_ai`.

Project settings cannot grant tool permissions; only global settings and the
command line can. A project file may deny tools. API keys are read from the
environment and never persisted. `contextLimit` (or `CODE_AI_CONTEXT_LIMIT`)
sets the effective context window in tokens; compaction triggers at 75% of it.
See [`.env.example`](.env.example) for the available variables.

## Sessions

Sessions are append-only JSONL files at `$CODE_AI_HOME/sessions/<id>.jsonl`
(default `~/.code_ai/sessions`). Each line is one record: `session_info`, a
conversation `message`, or a `compaction` (summary, token counts, and the recent
tail kept verbatim). Messages include tool calls and results, so a resumed
conversation is valid for the provider.

```sh
# Create or resume a named session
code_ai --session refactor "start the refactor"
code_ai --session refactor "now update the tests"

# Resume the newest session for this directory
code_ai --continue "keep going"
```

Print-mode persistence is opt-in: without `--session` or `--continue` the run is
ephemeral. The REPL and TUI create a session automatically and keep appending to
it; `/new` starts another one. In print mode the session id is printed to stderr
as `[session] <id>`. Malformed or truncated lines are skipped with warnings, and
an interrupted tool call is repaired on load by dropping the dangling tool use
(or orphaned result). A compaction record replaces the older messages with its
summary and replays the retained tail, so a resumed conversation matches the
in-memory history exactly. Compaction is skipped if the summarizer fails or the
summary would not reduce the estimated token count.

## Architecture

```text
cli/args ──► runtime ──► config, provider, tools, system prompt, session
                │
                ├─► modes/print ─────────────┐
                ├─► modes/repl  ─────────────┤
                └─► tui (Ink) ──► permissions │
                                                ▼
                             agent/loop ──► tools + permission gate
                                                │
                                                ▼
                                  session (append-only JSONL)
```

- `createAgentRuntime()` resolves config, selects the provider/model, assembles the
  system prompt, and activates a session once for every mode. Print, REPL, and TUI
  do not duplicate bootstrap logic.
- Provider logic is isolated behind a normalized streaming `Provider` interface.
  `createProvider()` resolves the provider from CLI options, the injected
  environment, and the model prefix, and reads only that provider's key and base
  URL, so tests and embedders never depend on the process-global environment.
- Provider adapters normalize SSE, usage, tool calls, and provider-specific errors
  into one event stream. Gemini's opaque thought signatures are kept on tool-call
  blocks so they survive persistence and resume.
- The agent loop owns turn control, tool-call assembly, permissions, usage totals,
  and the turn budget.
- Config resolves global, project, environment, and `.env` layers before any
  provider or tool is created; the system prompt is assembled once per run from
  the working directory, platform, tools, and optional user instructions.
- Tool calls are assembled only after the provider ends them; text streams
  immediately and partial tool arguments are never parsed.
- Tools execute sequentially through one permission gate in the execution layer;
  denials and tool failures become error results the model can react to.
- Tools never render UI; UIs never execute tools.
- Sessions are append-only JSONL and do not depend on the agent loop. Print mode
  records messages through a callback; interactive modes append as events arrive
  and repair an interrupted tail before the next turn.
- The REPL is turn-based: each line calls the shared print runner with accumulated
  history and the session store. The TUI consumes `AgentEvent`s directly, renders
  streamed text and tool states, and uses an async permission broker to bridge the
  agent's permission check to an Ink modal.
- Slash commands live in `modes/commands.ts` and are shared by both interactive
  modes, so `/help`, `/session`, `/new`, `/tools`, and `/permissions` cannot drift.
- Permissions are checked once, in the execution layer. Read-only tools are always
  allowed; print mode denies mutations unless `--yolo` is set. REPL and TUI ask the
  user; `--yolo` adds a CLI wildcard allow. Static policy precedence is CLI → global
  → project, and project grants can never authorize a mutating tool. Session
  grants are scoped to one tool name for the process.

Full design notes: [`docs/architecture.md`](docs/architecture.md).

## Testing

Offline tests run with Node's built-in test runner through `tsx`:

```sh
npm test                 # all unit tests
npm run test:providers   # SSE, Gemini/Anthropic/Groq adapters, registry, mock
```

Provider tests use recorded SSE fixtures and an injected `fetch`, so they never
need network access or an API key. Agent-loop, argument-parsing, print-mode, and
permission tests drive the mock provider and captured IO. Permission tests cover
source precedence, project-allow rejection, prompt decisions, session grants, and
scope clearing. Config tests cover settings validation, layer precedence, `.env`
loading, environment overrides, and permission filtering. Session tests cover
append/load round-trips, malformed-line warnings, compaction replay, interrupted
tool-call repair, listing, resume, and generated-id safety. Tool tests use
temporary directories, throwaway scripts, and temporary Git repositories, covering
path confinement, file editing, glob matching, grep filtering, timeouts, output
caps, and abort handling.

REPL tests script readline input and assert history reuse, session persistence,
slash commands, `/new`, prompt decisions, and interrupt handling. TUI tests render
the real Ink component headlessly with `ink-testing-library`, covering streamed
replies, typed slash commands, compaction notices, and the permission modal.
Compaction tests cover token estimation, safe split boundaries, summarizer
failure, cancellation, and append-only persistence. `--tui` non-TTY rejection
and interactive/print dispatch are covered through `main()` with injected IO.
Anthropic and Groq tests reuse the same recorded-SSE approach, covering tool-call
assembly, usage aggregation, history conversion, schema normalization, refusals,
and in-stream errors. Registry tests inject `env` to prove provider selection,
key fallbacks, and base-URL overrides without touching the process environment. A
real streaming check is available through `npm run smoke` with any provider key.

The suite currently contains 353 offline tests. Live provider streaming and
tool-call verification still requires a provider key; the model-facing tool
plumbing is covered by recorded fixtures and the mock provider.

## Roadmap

| Phase | Scope | Status |
| --- | --- | --- |
| 0 | Scaffold, strict TS, CLI entry, help | ✅ Complete |
| 1 | Core types, provider contract, Gemini + mock | ✅ Complete |
| 2 | Agent loop, print mode, CLI arguments | ✅ Complete |
| 3 | Read + Bash tools, tool-call loop | ✅ Complete |
| 4 | File tools, Git tools, offline tool tests | ✅ Complete |
| 5 | Permission policy, prompts, session grants | ✅ Complete |
| 6 | Config, system prompt, sessions | ✅ Complete |
| 7 | Print polish, REPL, Ink TUI | ✅ Complete |
| 8 | Context compaction | ✅ Complete |
| 9 | Anthropic + Groq, tests, docs | ✅ Complete |

## Security model

- File tools are restricted to the current working directory, including on Windows.
  `write` resolves the nearest existing ancestor so symlinked parents cannot escape.
- `find` and `grep` do not follow symlinks; `grep` skips binary files and files
  larger than 2 MiB.
- Mutating tools (`write`, `edit`, `bash`) require approval; read-only tools do not.
- In non-interactive print mode, mutating tools are denied unless `--yolo` is set.
- Static permission precedence is CLI → global → project. Project settings cannot
  grant a mutating tool, so a cloned repository cannot approve its own writes or
  shell commands. Only global settings and the CLI can grant mutations.
- Session files are plain JSONL and never contain API keys. Credentials stay in
  the environment (or a local `.env` that is not written by `code_ai`).
- `allow_session` grants one tool name for the current process only; the grant set
  is clearable and never written to disk.
- The `write` and `edit` tools only touch files inside the workspace. Git tools are
  read-only and never commit, stage, or checkout anything.
- The Bash tool cannot be sandboxed at the OS level: its approval gate is the
  security boundary. `--yolo` therefore allows arbitrary commands in the working
  directory and should be used deliberately.

## License

Unlicensed / private until the project owner chooses a license.
