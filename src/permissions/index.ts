export {
  createPermissionPolicy,
  type PermissionFallback,
  type PermissionGrant,
  PermissionPolicy,
  type PermissionPolicyOptions,
  type PermissionSource,
} from "./policy.js";
export { createPrintPermissionManager, PrintPermissionManager } from "./print.js";
export {
  createSessionPermissionManager,
  SessionPermissionManager,
  type SessionPermissionManagerOptions,
} from "./session.js";
export type {
  PermissionDecision,
  PermissionManager,
  PermissionPromptDecision,
  PermissionPrompter,
  PermissionRequest,
} from "./types.js";

import type { PermissionManager } from "./types.js";

/**
 * Conservative fallback used when no permission manager is supplied: read-only
 * tools work, mutating tools are denied.
 */
export const readOnlyPermissions: PermissionManager = {
  check({ toolName, mutating }) {
    return mutating
      ? {
          type: "deny",
          reason: `Tool '${toolName}' requires permission, but no approval handler is configured.`,
        }
      : { type: "allow" };
  },
};
