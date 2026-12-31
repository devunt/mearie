const hasToJSON = (value: unknown): value is { toJSON: () => unknown } =>
  typeof (value as { toJSON?: unknown } | null | undefined)?.toJSON === 'function';

/**
 * Stable JSON serialization with sorted keys.
 * Used for both variables and field arguments.
 * Values with a `toJSON` method, such as dates, are replaced by its result, as `JSON.stringify` does.
 * A `bigint` is written with an `n`, which no other value gives.
 * @internal
 * @param input - The value to stringify.
 * @returns The stable JSON string.
 */
export const stringify = (input: unknown): string => {
  const value = hasToJSON(input) ? input.toJSON() : input;

  if (value === null) return 'null';
  if (value === undefined) return 'undefined';

  const type = typeof value;

  if (type === 'string') return JSON.stringify(value as string);
  if (type === 'number' || type === 'boolean') return String(value as number | boolean);
  if (type === 'bigint') return `${value as bigint}n`;

  if (Array.isArray(value)) {
    return '[' + value.map((v) => stringify(v)).join(',') + ']';
  }

  if (type === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).toSorted();
    const pairs = keys.filter((k) => obj[k] !== undefined).map((k) => `"${k}":${stringify(obj[k])}`);
    return '{' + pairs.join(',') + '}';
  }

  return JSON.stringify(value) ?? '';
};

/**
 * Copies plain objects and lists, for variables that are kept. They can be reactive, and an effect that makes the cache
 * read them again later, for example with `clear`, would then depend on them.
 * @internal
 * @param value - The value to copy.
 * @returns The copy. Class instances, such as files and custom scalars, are not copied.
 */
export const copyPlain = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map((item: unknown) => copyPlain(item)) as T;
  if (typeof value !== 'object' || value === null) return value;

  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;

  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyPlain<unknown>(item)])) as T;
};

/**
 * Type guard to check if a value is nullish.
 * @internal
 * @param value - Value to check.
 * @returns True if the value is nullish.
 */
export const isNullish = (value: unknown): value is null | undefined => {
  return value === undefined || value === null;
};

/**
 * Deeply merges source value into target value, returning the merged result.
 * Objects are recursively merged, arrays are element-wise merged, primitives use last-write-wins.
 * @internal
 */
const deepMergeValue = (existing: unknown, incoming: unknown): unknown => {
  if (isNullish(existing) || isNullish(incoming)) {
    return incoming;
  }

  if (typeof existing !== 'object' || typeof incoming !== 'object') {
    return incoming;
  }

  if (Array.isArray(existing) && Array.isArray(incoming)) {
    return incoming.map((item: unknown, i: number): unknown =>
      i < existing.length ? deepMergeValue(existing[i] as unknown, item) : item,
    );
  }

  if (Array.isArray(existing) || Array.isArray(incoming)) {
    return incoming;
  }

  deepAssign(existing as Record<string, unknown>, incoming as Record<string, unknown>);
  return existing;
};

/**
 * Deeply merges source fields into target. Objects are recursively merged,
 * arrays are element-wise merged, primitives use last-write-wins.
 * @internal
 */
export const deepAssign = (target: Record<string, unknown>, source: Record<string, unknown>): void => {
  for (const key of Object.keys(source)) {
    target[key] = deepMergeValue(target[key], source[key]);
  }
};
