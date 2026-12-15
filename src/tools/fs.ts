import { errorMessage } from "../errors.js";

/** Format common filesystem failures with the path the user asked for. */
export function formatFsError(error: unknown, requested: string): string {
  if (isNodeError(error)) {
    switch (error.code) {
      case "ENOENT":
        return `File not found: ${requested}`;
      case "EACCES":
      case "EPERM":
        return `Permission denied: ${requested}`;
      case "EISDIR":
        return `Path is a directory: ${requested}`;
      case "ENOTDIR":
        return `Not a directory: ${requested}`;
      case "ENOSPC":
        return `No space left while writing: ${requested}`;
      default:
        return `Cannot access ${requested}: ${errorMessage(error)}`;
    }
  }
  return errorMessage(error);
}

export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}
