export type Validation<T> = { ok: true; value: T } | { ok: false; error: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requiredString(
  value: unknown,
  name: string,
  options: { allowEmpty?: boolean; trim?: boolean } = {},
): Validation<string> {
  if (typeof value !== "string") {
    return { ok: false, error: `'${name}' must be a string.` };
  }
  if (options.allowEmpty !== true && value.trim().length === 0) {
    return { ok: false, error: `'${name}' must be a non-empty string.` };
  }
  return { ok: true, value: options.trim === false ? value : value.trim() };
}

export function optionalString(
  value: unknown,
  name: string,
  fallback: string,
  options: { trim?: boolean } = {},
): Validation<string> {
  if (value === undefined) return { ok: true, value: fallback };
  return requiredString(value, name, options);
}

export function optionalBoolean(
  value: unknown,
  name: string,
  fallback: boolean,
): Validation<boolean> {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== "boolean") {
    return { ok: false, error: `'${name}' must be a boolean.` };
  }
  return { ok: true, value };
}

export function optionalInteger(
  value: unknown,
  name: string,
  fallback: number,
  minimum: number,
  maximum?: number,
): Validation<number> {
  if (value === undefined) return { ok: true, value: fallback };
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    (maximum !== undefined && value > maximum)
  ) {
    return {
      ok: false,
      error:
        maximum === undefined
          ? `'${name}' must be an integer >= ${minimum}.`
          : `'${name}' must be an integer between ${minimum} and ${maximum}.`,
    };
  }
  return { ok: true, value };
}

export function optionalEnum<T extends string>(
  value: unknown,
  name: string,
  allowed: readonly T[],
  fallback: T,
): Validation<T> {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    return { ok: false, error: `'${name}' must be one of: ${allowed.join(", ")}.` };
  }
  return { ok: true, value: value as T };
}
