import type { CliOptions } from "./cli/args.js";
import { loadConfig, type ResolvedConfig } from "./config/index.js";
import { CodeAiError } from "./errors.js";
import { buildSystemPrompt, promptTools } from "./prompt/system.js";
import {
  type CreateProviderOptions,
  createProvider,
  getContextWindow,
  getDefaultModel,
} from "./providers/index.js";
import type { Provider } from "./providers/types.js";
import { createSessionStore, type SessionStore } from "./session/index.js";
import { createDefaultTools, type Tool } from "./tools/index.js";
import type { Message } from "./types.js";

export interface RuntimeOptions {
  /** Working directory. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Environment source. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** OS home directory used for `~/.code_ai`. */
  homeDir?: string;
  /** Clock override, mostly for tests. */
  now?: () => Date;
}

export interface CreateRuntimeOptions extends RuntimeOptions {
  /** Create a fresh session when neither `--session` nor `--continue` is set. */
  autoSession?: boolean;
}

export interface AgentRuntime {
  cwd: string;
  env: NodeJS.ProcessEnv;
  config: ResolvedConfig;
  provider: Provider;
  model: string;
  /** Effective context window in tokens (CLI → settings → model catalogue). */
  contextLimit: number;
  tools: Tool[];
  system: string;
  history: Message[];
  sessionId: string | undefined;
  store: SessionStore | undefined;
  /** Non-fatal session load problems. */
  warnings: string[];
}

/**
 * Shared bootstrap for every mode: resolve config, create the provider, assemble
 * the system prompt, and activate the requested session. Modes decide how to
 * render output and which permission manager to use.
 */
export async function createAgentRuntime(
  cli: CliOptions,
  options: CreateRuntimeOptions = {},
): Promise<AgentRuntime> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const config = await loadConfig({
    cwd,
    env,
    ...(options.homeDir !== undefined ? { home: options.homeDir } : {}),
  });

  const providerOptions: CreateProviderOptions = { env };
  const providerId = cli.provider ?? config.provider;
  if (providerId !== undefined) providerOptions.provider = providerId;

  const selectedModel = cli.model ?? config.model;
  if (selectedModel !== undefined) providerOptions.model = selectedModel;

  const provider = createProvider(providerOptions);
  const model = selectedModel ?? getDefaultModel(provider.id).id;
  const contextLimit = cli.contextLimit ?? config.contextLimit ?? getContextWindow(model);

  const tools = createDefaultTools();
  const system = buildSystemPrompt({
    cwd,
    platform: process.platform,
    tools: promptTools(tools),
    ...(config.systemPrompt !== undefined ? { custom: config.systemPrompt } : {}),
    ...(options.now !== undefined ? { now: options.now() } : {}),
  });

  const warnings: string[] = [];
  let history: Message[] = [];
  let sessionId: string | undefined;
  let store: SessionStore | undefined;

  const sessionRequested =
    cli.continue || cli.session !== undefined || options.autoSession === true;

  if (sessionRequested) {
    store = createSessionStore({
      directory: config.sessionDir,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });

    if (cli.continue) {
      const latest = await store.latest(cwd);
      if (latest === undefined) {
        throw new CodeAiError(`No saved sessions found for ${cwd}.`, {
          code: "session_not_found",
        });
      }
      const loaded = await store.load(latest.id);
      history = loaded.messages;
      sessionId = latest.id;
      warnings.push(...loaded.warnings);
    } else if (cli.session !== undefined) {
      if (await store.exists(cli.session)) {
        const loaded = await store.load(cli.session);
        history = loaded.messages;
        sessionId = loaded.info.id;
        warnings.push(...loaded.warnings);
      } else {
        const created = await store.create({
          id: cli.session,
          cwd,
          provider: provider.id,
          model,
        });
        sessionId = created.info.id;
      }
    } else {
      const created = await store.create({ cwd, provider: provider.id, model });
      sessionId = created.info.id;
    }
  }

  return {
    cwd,
    env,
    config,
    provider,
    model,
    contextLimit,
    tools,
    system,
    history,
    sessionId,
    store,
    warnings,
  };
}
