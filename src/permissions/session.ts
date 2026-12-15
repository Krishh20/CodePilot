import type { PermissionPolicy } from "./policy.js";
import type {
  PermissionDecision,
  PermissionManager,
  PermissionPrompter,
  PermissionRequest,
} from "./types.js";

export interface SessionPermissionManagerOptions {
  /** Static policy checked before prompting. */
  policy?: PermissionPolicy;
}

/**
 * Interactive permission manager. Read-only tools run automatically; mutating
 * tools consult a static policy first, then the prompter. An `allow_session`
 * answer is remembered for that tool name until the manager is cleared.
 */
export class SessionPermissionManager implements PermissionManager {
  private readonly grants = new Set<string>();
  private readonly policy: PermissionPolicy | undefined;

  constructor(
    private readonly prompter: PermissionPrompter,
    options: SessionPermissionManagerOptions = {},
  ) {
    this.policy = options.policy;
  }

  async check(request: PermissionRequest): Promise<PermissionDecision> {
    if (!request.mutating) return { type: "allow" };
    if (this.grants.has(request.toolName)) return { type: "allow" };

    const policyDecision = this.policy?.evaluate(request);
    if (policyDecision !== undefined) return policyDecision;

    const decision = await this.prompter.ask(request);
    switch (decision.type) {
      case "allow":
        return { type: "allow" };
      case "allow_session":
        this.grants.add(request.toolName);
        return { type: "allow" };
      case "deny": {
        const reason = decision.reason?.trim();
        return {
          type: "deny",
          reason:
            reason !== undefined && reason.length > 0
              ? reason
              : `Tool '${request.toolName}' was denied by the user.`,
        };
      }
    }
  }

  hasSessionGrant(toolName: string): boolean {
    return this.grants.has(toolName);
  }

  listSessionGrants(): readonly string[] {
    return [...this.grants].sort();
  }

  clearSessionGrants(): void {
    this.grants.clear();
  }
}

export function createSessionPermissionManager(
  prompter: PermissionPrompter,
  options: SessionPermissionManagerOptions = {},
): SessionPermissionManager {
  return new SessionPermissionManager(prompter, options);
}
