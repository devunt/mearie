import { markRaw } from 'solid-js';
import { markSafeError } from '@solidjs/web';
import type { ObserverEmission, OperationError } from '@mearie/core';
import { AggregatedError, ExchangeError, GraphQLError, isExchangeError, isGraphQLError } from '@mearie/core';

/** The state of a query for one set of variables, which the memo of the query passes on. */
export type Emission<D> = ObserverEmission<D> & {
  /** The cache was cleared, so there is nothing to show until the result of the new request. */
  isCleared?: true;
};

export type SerializedError = {
  message: string;
  path?: GraphQLError['path'];
  locations?: GraphQLError['locations'];
  extensions?: GraphQLError['extensions'];
  graphql: boolean;
};

/**
 * What the memo of a query passes on during server rendering, in place of the emission. Solid serializes it into the
 * page, so it only tells the browser where to find the data:
 *
 * - `cache`: in the cache, which is sent separately. Parsed scalars may not be serializable.
 * - `initial`: in the `initialData` option.
 * - `data`: in the tag, as there is no cache.
 * - `error`: nowhere, the query failed.
 */
export type Tag =
  | { key: string; from: 'cache' | 'initial' }
  | { key: string; from: 'data'; data: unknown }
  | { key: string; from: 'error'; errors: SerializedError[] };

// GraphQL errors are part of the response, but any other error may carry details of the server.
const serializeError = (error: OperationError): SerializedError => {
  if (!isGraphQLError(error)) return { message: error.message, graphql: false };

  const { message, path, locations, extensions } = error;
  return {
    message,
    ...(path && { path }),
    ...(locations && { locations }),
    ...(extensions && { extensions }),
    graphql: true,
  };
};

const reviveError = ({ message, graphql, ...details }: SerializedError): OperationError =>
  graphql ? new GraphQLError(message, details) : new ExchangeError(message, { exchangeName: 'hydration' });

const emissions = new WeakMap<Tag, Emission<unknown>>();

/**
 * Creates the tag that stands for an emission on the server.
 * @internal
 * @param emission - The emission.
 * @param from - Where the browser finds its data.
 * @returns The tag.
 */
export const createTag = <D>(emission: Emission<D>, from: Tag['from']): Tag => {
  const { key, data, error } = emission;

  // The emission is not kept for an error, so that the server renders the same error as the browser.
  if (from === 'error') {
    return { key, from, errors: (error?.errors ?? []).map((item) => serializeError(item)) };
  }

  const tag: Tag = from === 'data' ? { key, from, data } : { key, from };
  emissions.set(tag, emission);
  return tag;
};

/**
 * Finds the emission a tag stands for.
 * @internal
 * @param tag - The tag.
 * @param find - Reads the emission in the browser if its data is not in the tag.
 * @returns The emission, or `undefined` if `find` has none.
 */
export const readTag = <D>(tag: Tag, find: (tag: Tag) => Emission<D> | undefined): Emission<D> | undefined => {
  let emission = emissions.get(tag) as Emission<D> | undefined;
  if (emission) return emission;

  if (tag.from === 'data') {
    emission = { key: tag.key, data: tag.data as D, error: undefined, metadata: undefined };
  } else if (tag.from === 'error') {
    // Solid replaces any other error with a generic one in production, both in the markup and in the page. This one
    // holds nothing but what the tag sends anyway.
    const error = markSafeError(new AggregatedError(tag.errors.map((item) => reviveError(item))));
    emission = { key: tag.key, data: undefined, error, metadata: undefined };
  } else {
    emission = find(tag);
  }

  if (emission) emissions.set(tag, emission);
  return emission;
};

/**
 * Tells a tag from an emission.
 * @internal
 * @param value - The value of the memo of a query.
 * @returns Whether it is a tag.
 */
export const isTag = (value: unknown): value is Tag => typeof value === 'object' && value !== null && 'from' in value;

/**
 * Tells whether reading the data has to throw. A failed request leaves the data on the screen as it is, but a violation
 * of `@required` means that the data itself is wrong by now.
 * @internal
 * @param emission - The emission.
 * @returns Whether to throw its error.
 */
export const shouldThrow = (emission: Emission<unknown>): boolean =>
  emission.error !== undefined &&
  (emission.data === undefined || emission.error.errors.some((error) => isExchangeError(error, 'required')));

/**
 * Identifies an object when Solid matches the new data with the data on the screen. Objects of different types may
 * share an `id`.
 * @internal
 * @param item - The object.
 * @returns The key, or `undefined` to match it by position.
 */
export const itemKey = (item: { id?: string | number | null; __typename?: string }): string | undefined =>
  item.id === undefined || item.id === null ? undefined : `${item.__typename ?? ''}:${item.id}`;

/**
 * Tells an object that is part of the data from a custom scalar that is a class instance.
 * @internal
 * @param value - The object, which is not a list.
 * @returns Whether it is a plain object.
 */
export const isPlainObject = (value: object): boolean => {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * Copies the objects and lists of what the app has passed, as they may be stores. A store changes later on, and until
 * the data for a change has loaded, Solid still gives the previous state to whoever reads it outside of a computation.
 * @internal
 * @param value - What the app has passed.
 * @param copies - The copies so far by their original, as an object may hold itself.
 * @returns The copy. Class instances, such as files and custom scalars, are not copied.
 */
export const copyPlain = <T>(value: T, copies = new Map<object, unknown>()): T => {
  if (typeof value !== 'object' || value === null) return value;

  const isList = Array.isArray(value);
  if (!isList && !isPlainObject(value)) return value;

  const known = copies.get(value);
  if (known) return known as T;

  if (isList) {
    const list: unknown[] = [];
    copies.set(value, list);
    for (const item of value as unknown[]) list.push(copyPlain(item, copies));
    return list as T;
  }

  const copy: Record<string, unknown> = {};
  copies.set(value, copy);
  for (const [name, item] of Object.entries(value)) {
    const field = copyPlain<unknown>(item, copies);
    // An assignment would set the prototype.
    if (name === '__proto__') Object.defineProperty(copy, name, { value: field, enumerable: true });
    else copy[name] = field;
  }
  return copy as T;
};

const visited = new WeakSet<object>();

/**
 * Keeps custom scalars that are class instances out of the store that the data goes into. Solid would wrap them in a
 * proxy, which cannot read their private fields.
 * @internal
 * @param value - The data. What it shares with data that was given before is skipped.
 */
export const keepScalars = (value: unknown): void => {
  if (typeof value !== 'object' || value === null || visited.has(value)) return;
  visited.add(value);

  if (Array.isArray(value) || isPlainObject(value)) {
    for (const item of Object.values(value)) keepScalars(item);
  } else {
    markRaw(value);
  }
};
