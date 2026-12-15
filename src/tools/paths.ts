import { realpath } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";

export class OutsideRootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutsideRootError";
  }
}

/**
 * Resolve `requested` against `root`, follow symlinks, and require the final
 * path to stay inside `root`. Comparison is case-insensitive on Windows.
 */
export async function resolveWithinRoot(root: string, requested: string): Promise<string> {
  const realRoot = await realpath(resolve(root));
  const candidate = resolve(realRoot, requested);

  if (!isWithinRoot(realRoot, candidate)) {
    throw new OutsideRootError(
      `Path '${requested}' is outside the working directory '${realRoot}'.`,
    );
  }

  const realCandidate = await realpath(candidate);
  if (!isWithinRoot(realRoot, realCandidate)) {
    throw new OutsideRootError(
      `Path '${requested}' resolves outside the working directory '${realRoot}'.`,
    );
  }

  return realCandidate;
}

export function isWithinRoot(root: string, target: string): boolean {
  const normalizedRoot = normalize(root).replace(/[\\/]+$/u, "");
  const normalizedTarget = normalize(target);
  return (
    normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}${sep}`)
  );
}

/**
 * Resolve a path that may not exist yet, while still requiring the final path to
 * stay inside `root`. Existing paths are resolved through `realpath`; for a new
 * file, the nearest existing ancestor is resolved first so a symlinked parent
 * cannot escape the workspace.
 */
export async function resolveForWrite(root: string, requested: string): Promise<string> {
  const realRoot = await realpath(resolve(root));
  const candidate = resolve(realRoot, requested);

  if (!isWithinRoot(realRoot, candidate)) {
    throw new OutsideRootError(
      `Path '${requested}' is outside the working directory '${realRoot}'.`,
    );
  }
  if (normalize(candidate) === normalize(realRoot)) {
    throw new OutsideRootError(`Path '${requested}' is the working directory itself.`);
  }

  const existing = await realpathIfExists(candidate);
  if (existing !== undefined) {
    if (!isWithinRoot(realRoot, existing)) {
      throw new OutsideRootError(
        `Path '${requested}' resolves outside the working directory '${realRoot}'.`,
      );
    }
    return existing;
  }

  let ancestor = dirname(candidate);
  const suffix = [basename(candidate)];

  while (true) {
    const realAncestor = await realpathIfExists(ancestor);
    if (realAncestor !== undefined) {
      if (!isWithinRoot(realRoot, realAncestor)) {
        throw new OutsideRootError(
          `Path '${requested}' resolves outside the working directory '${realRoot}'.`,
        );
      }

      const target = resolve(realAncestor, ...suffix);
      if (!isWithinRoot(realRoot, target)) {
        throw new OutsideRootError(
          `Path '${requested}' resolves outside the working directory '${realRoot}'.`,
        );
      }
      return target;
    }

    const parent = dirname(ancestor);
    if (parent === ancestor) {
      throw new OutsideRootError(`Cannot resolve '${requested}' inside '${realRoot}'.`);
    }
    suffix.unshift(basename(ancestor));
    ancestor = parent;
  }
}

async function realpathIfExists(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function normalize(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
