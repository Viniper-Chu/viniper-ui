/**
 * Detach a wire/persistence DTO using JSON's field omission and array semantics.
 * Missing top-level values are only accepted by the optional variant.
 */
export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function cloneOptionalJson<T>(value: T): T {
  return value === undefined ? value : cloneJson(value);
}
