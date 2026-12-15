import type {
  PermissionPromptDecision,
  PermissionPrompter,
  PermissionRequest,
} from "../permissions/types.js";

export interface PendingPermission {
  request: PermissionRequest;
}

/**
 * Async bridge between the agent's permission check and a React modal. The
 * prompter promise stays pending until the TUI answers or cancels it.
 */
export class PermissionBroker implements PermissionPrompter {
  private pending: PendingPermission | undefined;
  private resolver: ((decision: PermissionPromptDecision) => void) | undefined;
  private readonly listeners = new Set<() => void>();

  ask = (request: PermissionRequest): Promise<PermissionPromptDecision> => {
    if (this.pending !== undefined) {
      return Promise.reject(new Error("Another permission request is already pending."));
    }

    return new Promise<PermissionPromptDecision>((resolve) => {
      this.pending = { request };
      this.resolver = resolve;
      this.emit();
    });
  };

  respond = (decision: PermissionPromptDecision): void => {
    const resolver = this.resolver;
    if (resolver === undefined) return;

    this.pending = undefined;
    this.resolver = undefined;
    this.emit();
    resolver(decision);
  };

  cancel = (reason = "The permission request was cancelled."): void => {
    if (this.pending === undefined) return;
    this.respond({ type: "deny", reason });
  };

  getSnapshot = (): PendingPermission | undefined => this.pending;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
