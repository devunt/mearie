import { isHydratable } from 'solid-js';
import { getHydrationWriter, takeHydrationValue } from '@solidjs/web';
import type { Artifact, CacheSnapshot, Client, ClientOptions, OperationResult, SchemaMeta } from '@mearie/core';
import { cacheExchange, createClient } from '@mearie/core';
import { peek, pipe } from '@mearie/core/stream';
import { getClientId } from './client-provider.ts';

/** What a `CacheSnapshot` holds at runtime: the values of the fields of each entity, before scalars are parsed. */
type Storage = Record<string, Record<string, unknown>>;

const toStorage = (snapshot: CacheSnapshot): Storage => (snapshot as unknown as { storage: Storage }).storage;

const toSnapshot = (storage: Storage): CacheSnapshot => ({ storage }) as unknown as CacheSnapshot;

const transferKey = (clientId: string, index: number): string => `mearie:${clientId}:${index}`;

/**
 * Picks the fields that were not sent yet, or whose value changed since.
 * @internal
 * @param storage - Everything in the cache.
 * @param sent - The JSON of each field sent so far, by `entity.field`. The picked fields are added to it.
 * @returns The picked fields.
 */
export const takeUnsent = (storage: Storage, sent: Map<string, string>): Storage => {
  const unsent: Storage = {};

  for (const [entity, fields] of Object.entries(storage)) {
    for (const [field, value] of Object.entries(fields)) {
      if (value === undefined) continue;

      const id = `${entity}.${field}`;
      const json = JSON.stringify(value);
      if (sent.get(id) === json) continue;

      sent.set(id, json);
      (unsent[entity] ??= {})[field] = value;
    }
  }

  return unsent;
};

const isEmbedded = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !('__ref' in value);

const fillValue = (browser: unknown, server: unknown): unknown => {
  if (browser === undefined) return server;

  if (Array.isArray(browser) && Array.isArray(server) && browser.length === server.length) {
    return browser.map((item, index) => fillValue(item, server[index]));
  }

  if (isEmbedded(browser) && isEmbedded(server)) {
    return fillFields(browser, server);
  }

  return browser;
};

const fillFields = (browser: Record<string, unknown>, server: Record<string, unknown>): Record<string, unknown> => {
  const filled = { ...browser };
  for (const [field, value] of Object.entries(server)) {
    filled[field] = fillValue(browser[field], value);
  }
  return filled;
};

/**
 * Merges what the server sent into what the browser holds, without replacing a value of the browser. The browser may
 * have changed it since, and `hydrate` would neither keep that change nor tell the queries that show it.
 * @internal
 * @param browser - Everything in the cache of the browser.
 * @param server - The fields from the server.
 * @returns The merged entities, only those the server sent.
 */
export const fillMissing = (browser: Storage, server: Storage): Storage =>
  Object.fromEntries(
    Object.entries(server).map(([entity, fields]) => [entity, fillFields(browser[entity] ?? {}, fields)]),
  );

type Outbox = { nextIndex: number; sent: Map<string, string> };

const outboxes = new WeakMap<Client, Outbox>();

/**
 * Takes the next place in the sequence of cache pieces the server sends. Must be called under the owner of the query.
 *
 * The pieces are numbered per client rather than keyed by query. As each field is sent once, a query may depend on a
 * piece that was sent for another one, so the browser has to apply all of them.
 * @internal
 * @param client - The client.
 * @returns A function that sends what the cache holds by then and was not sent yet, or `undefined` if this render
 * cannot carry it. It has to be called in the end even if there was no result, as the response waits for it.
 */
export const openTransfer = (client: Client): (() => void) | undefined => {
  const cache = client.maybeExtension('cache');
  const clientId = getClientId(client);
  const writer = getHydrationWriter();
  if (!cache || clientId === undefined || !writer?.async || !isHydratable()) return;

  let outbox = outboxes.get(client);
  if (!outbox) {
    outbox = { nextIndex: 0, sent: new Map() };
    outboxes.set(client, outbox);
  }

  const { sent } = outbox;
  const { promise, resolve } = Promise.withResolvers<Storage>();
  if (!writer.write(transferKey(clientId, outbox.nextIndex), promise)) return;
  outbox.nextIndex += 1;

  let isSent = false;
  return () => {
    if (isSent) return;
    isSent = true;
    resolve(takeUnsent(toStorage(cache.extract()), sent));
  };
};

type Inbox = {
  nextIndex: number;
  /**
   * A client that holds only what the server sent. A query has to hydrate with what the server rendered, as Solid does
   * not compare the markup with the data. If the cache of the browser is ahead, the query must see that as a change.
   */
  replica: Client;
};

const inboxes = new WeakMap<Client, Inbox>();

const openInbox = (client: Client): Inbox => {
  let inbox = inboxes.get(client);
  if (!inbox) {
    const options = { schema: client.schema, scalars: client.scalars, exchanges: [cacheExchange()] };
    inbox = { nextIndex: 0, replica: createClient(options as ClientOptions<SchemaMeta>) };
    inboxes.set(client, inbox);
  }
  return inbox;
};

/**
 * Fills the cache of the browser with the pieces that arrived from the server, and with the ones still on their way
 * once they arrive.
 * @internal
 * @param client - The client.
 */
export const drainTransfer = (client: Client): void => {
  const cache = client.maybeExtension('cache');
  const clientId = getClientId(client);
  if (!cache || clientId === undefined) return;

  for (;;) {
    const value = takeHydrationValue<Storage>(transferKey(clientId, inboxes.get(client)?.nextIndex ?? 0));
    if (!value) return;

    const inbox = openInbox(client);
    inbox.nextIndex += 1;

    const apply = (piece: Storage): void => {
      // The caches write into what they are given, so they must not share it.
      inbox.replica.extension('cache').hydrate(toSnapshot(structuredClone(piece)));
      cache.hydrate(toSnapshot(fillMissing(toStorage(cache.extract()), piece)));
    };

    if (value.status === 'resolved') {
      apply(value.value);
    } else if (value.status === 'pending') {
      // It is rejected when the response is cut off.
      value.promise.then(apply, () => {});
    }
  }
};

/**
 * Returns the client that holds only what the server sent. Like a query, a fragment has to hydrate with what the server
 * rendered.
 * @internal
 * @param client - The client.
 * @returns The other client, or `undefined` if the server sent nothing.
 */
export const getReplica = (client: Client): Client | undefined => inboxes.get(client)?.replica;

/**
 * Replaces each class instance in a ref that holds the data itself, so that the server and the browser get the same key
 * for the same data. The fields of a parsed scalar may depend on the time zone, and so may its `toJSON`.
 * @internal
 * @param value - The ref, or a value in it.
 * @returns The value with an empty object in place of each instance, which still differs from `null`.
 */
export const blankInstances = (value: unknown): unknown => {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map((item) => blankInstances(item));

  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return {};
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, blankInstances(item)]));
};

// FNV-1a. The key itself grows with the list, and for a ref without identity it consists of parsed data.
const digest = (key: string | null): number => {
  let hash = 0x81_1c_9d_c5;
  for (const char of key ?? '') hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01_00_01_93);
  return hash >>> 0;
};

/**
 * Tells the browser which fragment the server renders. Must be called under the owner of the fragment.
 * @internal
 * @param id - The hydration id of the fragment.
 * @param key - The key of the fragment, or `null` if there is no ref.
 */
export const sendRendered = (id: string, key: string | null): void => {
  if (isHydratable()) getHydrationWriter()?.write(`mearie:${id}`, digest(key));
};

/**
 * Tells whether the server rendered this fragment with the same key. Only the first call can tell, as what the browser
 * renders after that is not hydrated.
 * @internal
 * @param id - The hydration id of the fragment.
 * @param readKey - Reads the key of the fragment, or `null` if there is no ref.
 * @returns Whether the key is the same, or `undefined` if there is nothing to hydrate.
 */
export const matchRendered = (id: string, readKey: () => string | null): boolean | undefined => {
  const rendered = takeHydrationValue<number>(`mearie:${id}`);
  return rendered?.status === 'resolved' ? rendered.value === digest(readKey()) : undefined;
};

/**
 * Reads what the server rendered for a query, which is what the browser has to hydrate it with. Unlike a request to the
 * client, this always answers at once, even if an exchange in front of the cache, such as `dedupExchange`, does not.
 * @internal
 * @param client - The client.
 * @param query - The query.
 * @param variables - The variables of the query.
 * @returns The result, or `undefined` if the server did not send all of it.
 */
export const readTransfer = (
  client: Client,
  query: Artifact<'query'>,
  variables: unknown,
): OperationResult | undefined => {
  const replica = getReplica(client);
  if (!replica) return;

  const operation = replica.createOperation(query, variables, { cache: { fetchPolicy: 'cache-only' } });
  const result = pipe(replica.executeOperation(operation), peek);
  return result.data === null ? undefined : result;
};
