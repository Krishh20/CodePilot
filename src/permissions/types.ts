export type PermissionDecision = { type: "allow" } | { type: "deny"; reason: string };

export interface PermissionRequest {
  toolName: string;
  /** True for tools that change the workspace or run commands. */
  mutating: boolean;
  input: unknown;
  /** Human-readable tool description, when the caller has one. */
  description?: string;
}

/** A prompt is allowed to grant permission for this tool for the rest of the session. */
export type PermissionPromptDecision =
  | { type: "allow" }
  | { type: "allow_session" }
  | { type: "deny"; reason?: string };

export interface PermissionPrompter {
  ask(request: PermissionRequest): PermissionPromptDecision | Promise<PermissionPromptDecision>;
}

export interface PermissionManager {
  check(request: PermissionRequest): PermissionDecision | Promise<PermissionDecision>;
}
