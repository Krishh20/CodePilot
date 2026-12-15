import type { PermissionDecision, PermissionManager, PermissionRequest } from "./types.js";

export type PermissionSource = "cli" | "global" | "project";

export interface PermissionGrant {
  source: PermissionSource;
  /** Exact tool name, or "*" for every tool. */
  tool: string;
  decision: "allow" | "deny";
}

export type PermissionFallback = (request: PermissionRequest) => PermissionDecision;

export interface PermissionPolicyOptions {
  grants?: readonly PermissionGrant[];
  /** Used only when no grant matches. Defaults to deny. */
  fallback?: PermissionFallback;
}

const SOURCE_RANK: Record<PermissionSource, number> = {
  cli: 0,
  global: 1,
  project: 2,
};

/**
 * A static permission policy with explicit source precedence: CLI, then global
 * settings, then project settings. Read-only tools are always allowed. Project
 * grants may deny a tool but can never grant permission, so a cloned repository
 * cannot approve its own writes or shell commands.
 */
export class PermissionPolicy implements PermissionManager {
  private readonly grants: readonly PermissionGrant[];
  private readonly fallback: PermissionFallback;

  constructor(options: PermissionPolicyOptions = {}) {
    this.grants = [...(options.grants ?? [])];
    this.fallback =
      options.fallback ??
      ((request) => ({
        type: "deny",
        reason: `Tool '${request.toolName}' is not permitted by the current policy.`,
      }));
  }

  /** Return a grant decision, or undefined when no grant applies. */
  evaluate(request: PermissionRequest): PermissionDecision | undefined {
    if (!request.mutating) return { type: "allow" };

    const matches: Array<{
      grant: PermissionGrant;
      rank: number;
      specificity: number;
      index: number;
    }> = [];

    this.grants.forEach((grant, index) => {
      if (grant.tool !== "*" && grant.tool !== request.toolName) return;
      matches.push({
        grant,
        rank: SOURCE_RANK[grant.source],
        specificity: grant.tool === "*" ? 1 : 0,
        index,
      });
    });

    matches.sort((a, b) => a.rank - b.rank || a.specificity - b.specificity || a.index - b.index);

    for (const { grant } of matches) {
      // Project settings are advisory at most: they cannot grant permission.
      if (grant.source === "project" && grant.decision === "allow") continue;
      if (grant.decision === "allow") return { type: "allow" };
      return {
        type: "deny",
        reason: `Tool '${request.toolName}' is denied by ${grant.source} policy.`,
      };
    }

    return undefined;
  }

  check(request: PermissionRequest): PermissionDecision {
    return this.evaluate(request) ?? this.fallback(request);
  }
}

export function createPermissionPolicy(options: PermissionPolicyOptions = {}): PermissionPolicy {
  return new PermissionPolicy(options);
}
