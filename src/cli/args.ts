import { isProviderId, PROVIDER_IDS, type ProviderId } from "../providers/types.js";
import { isValidSessionId } from "../session/index.js";

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export interface CliOptions {
  help: boolean;
  version: boolean;
  /** Reserved for the permission layer that ships with the first mutating tool. */
  yolo: boolean;
  /** Launch the Ink terminal UI. */
  tui: boolean;
  /** Effective context window in tokens; overrides settings and the model default. */
  contextLimit?: number;
  /** Resume or create this session id. */
  session?: string;
  /** Resume the most recent session in the working directory. */
  continue: boolean;
  prompt?: string;
  model?: string;
  provider?: ProviderId;
}

/**
 * Parse CLI arguments. Everything that is not an option is part of the prompt,
 * so `code_ai write a haiku` and `code_ai "write a haiku"` are equivalent.
 * A `--` marker ends option parsing for prompts that begin with `-`.
 */
export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    help: false,
    version: false,
    yolo: false,
    tui: false,
    continue: false,
  };
  const promptParts: string[] = [];
  let endOfOptions = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;

    if (endOfOptions) {
      promptParts.push(arg);
      continue;
    }

    if (arg === "--") {
      endOfOptions = true;
      continue;
    }

    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }

    if (arg === "-v" || arg === "--version") {
      options.version = true;
      continue;
    }

    if (arg === "--yolo") {
      options.yolo = true;
      continue;
    }

    if (arg === "--tui") {
      options.tui = true;
      continue;
    }

    if (arg === "--context-limit") {
      options.contextLimit = parsePositiveInteger(
        takeValue(argv, index, "--context-limit"),
        "--context-limit",
      );
      index += 1;
      continue;
    }

    if (arg.startsWith("--context-limit=")) {
      options.contextLimit = parsePositiveInteger(
        inlineValue(arg, "--context-limit"),
        "--context-limit",
      );
      continue;
    }

    if (arg === "-c" || arg === "--continue") {
      options.continue = true;
      continue;
    }

    if (arg === "-s" || arg === "--session") {
      options.session = parseSessionId(takeValue(argv, index, "--session"));
      index += 1;
      continue;
    }

    if (arg.startsWith("--session=")) {
      options.session = parseSessionId(inlineValue(arg, "--session"));
      continue;
    }

    if (arg === "-m" || arg === "--model") {
      options.model = takeValue(argv, index, "--model");
      index += 1;
      continue;
    }

    if (arg.startsWith("--model=")) {
      options.model = inlineValue(arg, "--model");
      continue;
    }

    if (arg === "--provider") {
      options.provider = parseProvider(takeValue(argv, index, "--provider"));
      index += 1;
      continue;
    }

    if (arg.startsWith("--provider=")) {
      options.provider = parseProvider(inlineValue(arg, "--provider"));
      continue;
    }

    if (arg.startsWith("-") && arg !== "-") {
      throw new UsageError(`Unknown option '${arg}'.`);
    }

    promptParts.push(arg);
  }

  const prompt = promptParts.join(" ").trim();
  if (prompt.length > 0) options.prompt = prompt;
  if (options.continue && options.session !== undefined) {
    throw new UsageError("Options '--continue' and '--session' cannot be combined.");
  }
  return options;
}

function takeValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]?.trim();
  if (value === undefined || value.length === 0 || value.startsWith("-")) {
    throw new UsageError(`Option '${flag}' requires a value.`);
  }
  return value;
}

function inlineValue(arg: string, flag: string): string {
  const value = arg.slice(flag.length + 1).trim();
  if (value.length === 0) {
    throw new UsageError(`Option '${flag}' requires a value.`);
  }
  return value;
}

function parseProvider(value: string): ProviderId {
  const normalized = value.trim().toLowerCase();
  if (!isProviderId(normalized)) {
    throw new UsageError(
      `Unknown provider '${value}'. Available providers: ${PROVIDER_IDS.join(", ")}.`,
    );
  }
  return normalized;
}

function parsePositiveInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new UsageError(`Option '${flag}' must be a positive integer (got '${value}').`);
  }
  return parsed;
}

function parseSessionId(value: string): string {
  if (!isValidSessionId(value)) {
    throw new UsageError(
      `Invalid session id '${value}'. Use letters, digits, '.', '_' or '-' (max 128 characters).`,
    );
  }
  return value;
}
