import { type PermissionGrant, PermissionPolicy } from "./policy.js";
import type { PermissionDecision, PermissionManager, PermissionRequest } from "./types.js";

export interface PrintPermissionOptions {
  allowMutations?: boolean;
  /** Static grants loaded from settings. */
  grants?: readonly PermissionGrant[];
}

/**
 * Non-interactive policy for print mode. Read-only tools are always allowed;
 * mutating tools require `--yolo` or an explicit static grant from global
 * settings. Project grants cannot approve mutations because the policy layer
 * ignores project `allow` decisions.
 */
export class PrintPermissionManager implements PermissionManager {
  private readonly policy: PermissionPolicy;

  constructor(options: boolean | PrintPermissionOptions = false) {
    const resolved = typeof options === "boolean" ? { allowMutations: options } : options;

    const grants: PermissionGrant[] = [];
    if (resolved.allowMutations === true) {
      grants.push({ source: "cli", tool: "*", decision: "allow" });
    }
    grants.push(...(resolved.grants ?? []));

    this.policy = new PermissionPolicy({
      grants,
      fallback: (request) => ({
        type: "deny",
        reason:
          `Tool '${request.toolName}' changes the workspace or runs a command. ` +
          "Re-run with --yolo to allow mutating tools in print mode.",
      }),
    });
  }

  check(request: PermissionRequest): PermissionDecision {
    return this.policy.check(request);
  }
}

export function createPrintPermissionManager(
  allowMutations: boolean,
  grants: readonly PermissionGrant[] = [],
): PrintPermissionManager {
  return new PrintPermissionManager({ allowMutations, grants });
}
