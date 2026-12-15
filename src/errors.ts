export interface CodeAiErrorOptions {
  code?: string;
  cause?: unknown;
}

export class CodeAiError extends Error {
  readonly code: string | undefined;

  constructor(message: string, options: CodeAiErrorOptions = {}) {
    const errorOptions = options.cause === undefined ? undefined : { cause: options.cause };
    super(message, errorOptions);
    this.name = "CodeAiError";
    this.code = options.code;
  }
}

export interface ProviderErrorOptions extends CodeAiErrorOptions {
  provider: string;
  status?: number;
  retryable?: boolean;
}

export class ProviderError extends CodeAiError {
  readonly provider: string;
  readonly status: number | undefined;
  readonly retryable: boolean;

  constructor(message: string, options: ProviderErrorOptions) {
    super(message, options);
    this.name = "ProviderError";
    this.provider = options.provider;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

export function isAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

export function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
