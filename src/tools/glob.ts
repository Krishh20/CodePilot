/**
 * Match a workspace-relative path against a small, predictable glob dialect:
 * `*` and `?` stay inside one path segment, `**` spans segments, and a double
 * star followed by a slash matches zero or more leading directories. Patterns
 * without a slash match the file name at any depth.
 */
export function matchesGlob(relativePath: string, pattern: string): boolean {
  const normalizedPath = normalizePath(relativePath);
  let normalizedPattern = normalizePath(pattern);
  if (!normalizedPattern.includes("/")) {
    normalizedPattern = `**/${normalizedPattern}`;
  }
  return new RegExp(`^${toRegExpSource(normalizedPattern)}$`, "u").test(normalizedPath);
}

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function toRegExpSource(pattern: string): string {
  let source = "";
  let index = 0;

  while (index < pattern.length) {
    const char = pattern[index] as string;

    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 2;
        if (pattern[index] === "/") {
          source += "(?:.*/)?";
          index += 1;
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
        index += 1;
      }
      continue;
    }

    if (char === "?") {
      source += "[^/]";
      index += 1;
      continue;
    }

    source += escapeRegExp(char);
    index += 1;
  }

  return source;
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
}
