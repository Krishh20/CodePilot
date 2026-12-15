import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { abortError } from "../errors.js";

export interface WalkEntry {
  absolute: string;
  /** Path relative to the walk root, using forward slashes. */
  relative: string;
  isDirectory: boolean;
}

export interface WalkOptions {
  includeHidden?: boolean;
  /** Follows the abort signal between entries. */
  signal?: AbortSignal;
}

/**
 * Walk a directory without following symlinks. Hidden entries are skipped by
 * default. Entries in each directory are sorted for deterministic results.
 */
export async function* walkTree(
  root: string,
  options: WalkOptions = {},
): AsyncGenerator<WalkEntry, void, void> {
  yield* walkDirectory(root, root, options, true);
}

async function* walkDirectory(
  root: string,
  directory: string,
  options: WalkOptions,
  isRoot: boolean,
): AsyncGenerator<WalkEntry, void, void> {
  if (options.signal?.aborted) throw abortError();

  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isRoot) throw error;
    return;
  }

  entries.sort((a, b) => compareNames(a.name, b.name));

  for (const entry of entries) {
    if (options.signal?.aborted) throw abortError();
    if (options.includeHidden !== true && entry.name.startsWith(".")) continue;

    const absolute = join(directory, entry.name);
    const relativePath = relative(root, absolute).replaceAll("\\", "/");

    if (entry.isDirectory()) {
      yield { absolute, relative: relativePath, isDirectory: true };
      yield* walkDirectory(root, absolute, options, false);
    } else if (entry.isFile()) {
      yield { absolute, relative: relativePath, isDirectory: false };
    }
    // Symlinks are deliberately ignored so a link cannot escape the root or
    // create a traversal cycle.
  }
}

function compareNames(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
