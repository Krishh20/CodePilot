# code_ai

A modular, provider-agnostic AI coding agent for the terminal, built with
TypeScript. It streams replies, edits your workspace through tool calls, gates
file changes behind permissions, keeps resumable sessions, and compacts long
conversations automatically.

## Features

- **One agent, four providers.** Gemini, Anthropic, Groq, and an offline mock
  share the same streaming interface.
- **Real workspace tools.** Read, write, and edit files; list, find, and grep;
  run shell commands; inspect Git status, log, and diffs.
- **Gated mutations.** Read-only tools run automatically. `write`, `edit`, and
  `bash` require approval in interactive modes and are denied in print mode
  unless explicitly allowed.
- **Persistent sessions.** Conversations are stored as append-only JSONL and can
  be resumed by id or by "most recent".
- **Automatic compaction.** Older turns are summarized at 75% of the context
  window while recent messages stay verbatim.
- **Three front ends.** Non-interactive print mode, a turn-based REPL, and a
  full-screen Ink TUI.
- **Layered configuration.** Global, project, environment, and `.env` settings
  with strict validation.

## Requirements

- Node.js **>= 22** (developed on Node 24)
- npm 10+
- Optional: `git` on `PATH` for the Git tools
- An API key for a live provider, or use the offline `mock` provider

## Installation

```sh
npm install
npm run build
npm start -- --help
```

Use `npm run dev -- <args>` to run from source. To expose the `code_ai`
command globally, run `npm link` once.

## Quick start

```powershell
# Offline — no API key required
npm start -- --provider mock "write a haiku about TypeScript"

# Live providers (PowerShell)
$env:GEMINI_API_KEY="your-key";    npm start -- "write a haiku about TypeScript"
$env:ANTHROPIC_API_KEY="your-key"; npm start -- --provider anthropic "write a haiku"
$env:GROQ_API_KEY="your-key";      npm start -- --provider groq "write a haiku"

# Interactive modes
npm start -- --provider mock          # REPL
npm start -- --provider mock --tui    # full-screen TUI (requires a TTY)
```

For bash or zsh, replace `$env:KEY="..."` with `export KEY="..."`. API keys are
read from the environment only and are never written to disk.

A live smoke test is available with `npm run smoke`; select the provider with
`CODE_AI_PROVIDER` (or a model id) and set its key first.

## Providers and models

| Provider | API key | Default model |
| --- | --- | --- |
| `gemini` | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | `gemini-4-hydrogen` |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-sonnet-4-5` |
| `groq` | `GROQ_API_KEY` | `llama-3.3-70b-versatile` |
| `mock` | — | `mock-echo` |

| Provider | Models (context window) |
| --- | --- |
| `gemini` | `gemini-4-hydrogen` (default), `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite` — 1M tokens |
| `anthropic` | `claude-sonnet-4-5` (default), `claude-opus-4-1`, `claude-haiku-4-5` — 200K tokens |
| `groq` | `llama-3.3-70b-versatile` (default), `llama-3.1-8b-instant`, `openai/gpt-oss-120b` — 131,072 tokens |
| `mock` | `mock-echo` — 128,000 tokens |

Provider selection order: `--provider`, then `CODE_AI_PROVIDER` or the
`provider` setting, then the model-family prefix (for example `claude*` →
Anthropic, `llama*` or `openai/*` → Groq, `gemini*` → Gemini, `mock*` → mock),
then the default provider (`gemini`). Model ids from the catalogue always imply
their provider.

Only the selected provider's key is required; setting another provider's key
alone does not select it. The `mock` provider is a deterministic offline echo
useful for checks without credentials. Gemini 4 and 3.6+ models ignore
`temperature`. Provider endpoints can be redirected with
`CODE_AI_GEMINI_BASE_URL`, `CODE_AI_ANTHROPIC_BASE_URL`, and
`CODE_AI_GROQ_BASE_URL` for proxies or gateways.

## Usage

```sh
code_ai [options] [prompt...]    # print mode
code_ai [options]                # REPL when stdin/stdout are TTYs
code_ai --tui [prompt...]        # Ink terminal UI
```

Positional arguments are joined with spaces, so `code_ai write a haiku` and
`code_ai "write a haiku"` are equivalent. Use `--` to end option parsing for
prompts that begin with `-`. The examples below assume `code_ai` is on `PATH`;
otherwise use `npm start -- <args>` (or `npm run dev -- <args>` from source).

| Option | Description |
| --- | --- |
| `-m, --model <id>` | Model to use (default: the provider's default model) |
| `--provider <id>` | `gemini`, `anthropic`, `groq`, or `mock` |
| `--tui` | Launch the full-screen Ink UI (requires a TTY) |
| `--context-limit <tokens>` | Context window before compaction (default: model limit) |
| `--yolo` | Skip approval prompts for mutating tools |
| `-s, --session <id>` | Resume session `<id>`, creating it if needed |
| `-c, --continue` | Resume the newest session in this directory |
| `-h, --help` | Show help and exit |
| `-v, --version` | Print the version and exit |

Replies stream to stdout. Tool activity and warnings go to stderr, so output
stays pipeable. The loop runs at most 20 provider turns per run by default,
including tool follow-ups; override with `maxTurns` or `CODE_AI_MAX_TURNS`.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Unexpected failure or turn limit reached |
| `2` | Usage error, configuration error, provider failure, or `--tui` without a TTY |
| `130` | Interrupted with Ctrl+C |

### REPL commands

| Command | Description |
| --- | --- |
| `/help` | Show available commands |
| `/session` | Show the active session |
| `/new` | Start a new session |
| `/tools` | List available tools |
| `/permissions` | List session permission grants |
| `/exit`, `/quit` | Leave the REPL |

When a mutating tool asks for approval, answer `y` to allow once, `a` to allow
that tool for the session, or `n` to deny. In the TUI, use `y`, `a`, or `n` /
Escape.

## Configuration

Configuration loads in this order, with later layers winning field by field:

1. Global settings — `~/.code_ai/settings.json`
2. Project settings — `<project>/.code_ai/settings.json`
3. Environment variables, including a project `.env` (existing shell variables win)

```json
{
  "provider": "anthropic",
  "model": "claude-sonnet-4-5",
  "maxTokens": 8192,
  "temperature": 0.2,
  "maxTurns": 20,
  "contextLimit": 200000,
  "systemPrompt": "Follow the repository conventions.",
  "permissions": {
    "allow": ["bash"],
    "deny": ["write"]
  }
}
```

| Setting | Description |
| --- | --- |
| `provider` | Provider id |
| `model` | Model id |
| `maxTokens` | Maximum output tokens per response |
| `temperature` | Sampling temperature, `0`–`2` |
| `maxTurns` | Maximum provider turns per run |
| `contextLimit` | Effective context window in tokens |
| `systemPrompt` | Extra instructions appended to the built-in prompt |
| `permissions.allow` / `permissions.deny` | Tool names, or `*` for all tools |

Unknown keys and invalid values are rejected with exit code `2`. A project
settings file may deny tools but cannot grant them; only global settings and the
CLI can authorize mutations.

| Environment variable | Description |
| --- | --- |
| `CODE_AI_PROVIDER` | Default provider |
| `CODE_AI_MODEL` | Default model id |
| `CODE_AI_MAX_TOKENS` | Maximum output tokens per response |
| `CODE_AI_TEMPERATURE` | Sampling temperature, `0`–`2` |
| `CODE_AI_MAX_TURNS` | Maximum provider turns per run |
| `CODE_AI_CONTEXT_LIMIT` | Context window in tokens before compaction |
| `CODE_AI_SYSTEM_PROMPT` | Extra system instructions |
| `CODE_AI_HOME` | Settings and session directory (default: `~/.code_ai`) |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | Gemini credentials |
| `ANTHROPIC_API_KEY` | Anthropic credentials |
| `GROQ_API_KEY` | Groq credentials |
| `CODE_AI_GEMINI_BASE_URL` | Override the Gemini endpoint |
| `CODE_AI_ANTHROPIC_BASE_URL` | Override the Anthropic endpoint |
| `CODE_AI_GROQ_BASE_URL` | Override the Groq endpoint |

`.env` supports `KEY=value`, optional `export`, comments, and quoted values; it
never overrides variables already present in the shell. Relative
`CODE_AI_HOME` values resolve against the working directory and `~` expands to
your home directory. See [`.env.example`](.env.example) for a template.

## Tools

| Tool | Mutating | Purpose |
| --- | --- | --- |
| `read` | No | Read a UTF-8 file with numbered lines; paged with `offset`/`limit`. |
| `write` | Yes | Create or replace a complete file, creating parent directories. |
| `edit` | Yes | Replace exact text; requires a unique match unless `replaceAll` is set. |
| `ls` | No | List one directory, including hidden entries. |
| `find` | No | Recursively match files and directories with a small glob dialect. |
| `grep` | No | Search text files with a JavaScript regular expression. |
| `bash` | Yes | Run a shell command in the working directory. |
| `git_status` | No | Show the branch and short working-tree status. |
| `git_log` | No | Show recent commits in one-line format. |
| `git_diff` | No | Show unstaged or staged changes, optionally for one path. |

File tools stay inside the working directory. `write` also checks the nearest
existing ancestor, so a symlinked parent cannot escape the workspace. Limits:
`read` returns at most 2,000 lines by default (5,000 maximum) and 512 KiB;
`bash` defaults to a 120-second timeout (600-second maximum) and 512 KiB of
output; `find` and `grep` default to 200 results (5,000 maximum); `grep` skips
binary files and files larger than 2 MiB; Git commands cap output at 512 KiB and
time out after 30 seconds. Git tools require `git` on `PATH`.

## Permissions and security

- Read-only tools run automatically. `write`, `edit`, and `bash` are mutating and
  require approval.
- Print mode is non-interactive: mutations are denied unless `--yolo` or a global
  settings grant allows them.
- Static grants use explicit precedence: **CLI (`--yolo`) → global settings →
  project settings**. A project grant can never authorize a mutating tool;
  project denials are still honored.
- Interactive approvals apply to one call (`allow`) or one tool until the process
  exits or `/new` is used (`allow_session`). Session grants are never persisted.
- Denials and tool failures become normal error results, so the model can adapt
  instead of crashing the turn.
- File tools resolve real paths and reject anything outside the working
  directory, including symlinked parents for new files. `find` and `grep` do not
  follow symlinks.
- The Bash tool cannot be sandboxed at the OS level: its approval gate is the
  security boundary. Use `--yolo` deliberately.

## Sessions and context management

Sessions are append-only JSONL files at `$CODE_AI_HOME/sessions/<id>.jsonl`
(default `~/.code_ai/sessions`). Each line is a `session_info`, `message`, or
`compaction` record. Messages include tool calls and results, so a resumed
conversation remains valid for the provider.

```sh
code_ai --session refactor "start the refactor"
code_ai --session refactor "now update the tests"
code_ai --continue "keep going"
```

Print mode is ephemeral unless `--session` or `--continue` is supplied; the
session id is printed to stderr as `[session] <id>`. The REPL and TUI create a
session automatically. Malformed lines are skipped with warnings, and an
interrupted tool call is repaired on load.

Compaction triggers when the conversation reaches 75% of the effective context
window. The last six messages stay verbatim; older turns are summarized by the
same provider and stored as a single summary message. Compaction is skipped if
the summarizer fails or the summary would not reduce the token count. Set the
window with `--context-limit`, `contextLimit`, or `CODE_AI_CONTEXT_LIMIT`.

## Testing and development

| Command | Purpose |
| --- | --- |
| `npm run dev -- <args>` | Run the CLI from source with `tsx` |
| `npm run build` | Type-check and compile to `dist/` |
| `npm start -- <args>` | Run the compiled CLI |
| `npm run check` | Typecheck plus Biome lint/format check |
| `npm test` | Run the offline test suite |
| `npm run test:providers` | Run provider tests only |
| `npm run smoke` | Stream one real (or mock) completion |
| `npm run lint:fix` | Apply safe Biome fixes |
| `npm run format` | Format with Biome |

The suite contains 353 offline tests. Provider tests use recorded SSE fixtures
and an injected `fetch`, so they need no network access or API key. Agent, CLI,
REPL, and TUI tests use the mock provider; session and compaction tests run
entirely offline as well.

## Architecture overview

```text
cli/args ──► runtime ──► config, provider, tools, prompt, session
                │
                ├─► print / REPL / TUI ──► permissions
                │                              │
                └────────────► agent loop ─────┘
                                   │
                                   ▼
                        tools + append-only sessions
```

- `createAgentRuntime()` resolves configuration, selects the provider and model,
  builds the tool registry and system prompt, and activates the session once for
  every mode.
- Provider adapters normalize streaming text, tool calls, usage, and errors into
  one event stream.
- The agent loop owns turn control, tool-call assembly, permissions, usage totals,
  and the turn budget. Tools execute sequentially through a single permission
  gate.
- UIs render events and never execute tools. Sessions are independent of the UI
  and are written append-only.

Full design notes: [`docs/architecture.md`](docs/architecture.md).

## License

Private and unlicensed until the project owner chooses a license.
