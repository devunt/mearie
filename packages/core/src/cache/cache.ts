import type { Artifact, DataOf, FragmentRefs, SchemaMeta, VariablesOf } from '@mearie/shared';
import { normalize } from './normalize.ts';
import { denormalize } from './denormalize.ts';
import {
  makeDependencyKey,
  makeEntityKey,
  makeFieldKeyFromArgs,
  getFragmentVars,
  parseDependencyKey,
  isEqual,
  mergeFields,
} from './utils.ts';
import { RootFieldKey, FragmentRefKey, EntityLinkKey } from './constants.ts';
import type {
  CacheNotification,
  CacheSnapshot,
  DependencyKey,
  FieldChange,
  FieldKey,
  FieldValue,
  InvalidateTarget,
  Patch,
  StalledInfo,
  Storage,
  StorageKey,
  Subscription,
  EntityKey,
} from './types.ts';
import { CursorRegistry, replaceCursors, traceSelections } from './cursor.ts';
import { classifyChanges, processScalarChanges, processStructuralChanges } from './change.ts';
import { diffSnapshots } from './diff.ts';
import { OptimisticStack } from './optimistic.ts';
import { applyPatchesImmutable } from './patch.ts';

/**
 * A normalized cache that stores and manages GraphQL query results and entities.
 * Supports entity normalization, cache invalidation, and reactive updates through subscriptions.
 */
export class Cache {
  #schemaMeta: SchemaMeta;
  #storage = { [RootFieldKey]: {} } as Storage;
  #registry = new CursorRegistry();
  #subscriptions = new Map<number, Subscription>();
  #stalled = new Map<number, StalledInfo>();
  #optimistic = new OptimisticStack();
  #nextId = 1;
  #stale = new Set<string>();

  constructor(schemaMetadata: SchemaMeta) {
    this.#schemaMeta = schemaMetadata;
  }

  /**
   * Writes a query result to the cache, normalizing entities.
   * @param artifact - GraphQL document artifact.
   * @param variables - Query variables.
   * @param data - Query result data.
   * @param layer - Key of the optimistic layer that this result replaces.
   */
  writeQuery<T extends Artifact>(artifact: T, variables: VariablesOf<T>, data: DataOf<T>, layer?: string): void {
    // The patches of the rollback are sent together with those of the result, so nobody sees the data in between.
    const { patches, lost } = this.#rollback(layer);
    const changes: FieldChange[] = [];
    const staleClearedKeys = new Set<DependencyKey>();
    const entityStaleCleared = new Set<StorageKey>();

    normalize(
      this.#schemaMeta,
      artifact.selections,
      this.#storage,
      data,
      variables as Record<string, unknown>,
      (storageKey, fieldKey, oldValue, newValue) => {
        const depKey = makeDependencyKey(storageKey, fieldKey);

        if (this.#stale.delete(depKey)) {
          staleClearedKeys.add(depKey);
        }

        if (!entityStaleCleared.has(storageKey) && this.#stale.delete(storageKey as string)) {
          entityStaleCleared.add(storageKey);
        }

        this.#optimistic.record(null, depKey, oldValue as FieldValue, newValue as FieldValue);

        if (!isEqual(oldValue, newValue)) {
          changes.push({
            depKey,
            storageKey,
            fieldKey,
            oldValue: oldValue as FieldValue,
            newValue: newValue as FieldValue,
          });
        }
      },
    );

    for (const [subId, added] of this.#collectPatches(changes)) {
      const joined = [...(patches.get(subId) ?? []), ...added];
      const sub = this.#subscriptions.get(subId);
      // Patches in place cannot follow one that replaces the whole data.
      const isReplaced = sub && patches.has(subId) && joined.some(({ path }) => path.length === 0);
      patches.set(subId, isReplaced ? [{ type: 'set', path: [], value: sub.data }] : joined);
    }
    this.#sendPatches(patches);

    this.#notifyStaleCleared(staleClearedKeys, entityStaleCleared, changes);
    this.#notifyLost(lost);
  }

  /**
   * Reads a query result from the cache, denormalizing entities if available.
   * @param artifact - GraphQL document artifact.
   * @param variables - Query variables.
   * @returns Denormalized query result or null if not found.
   */
  readQuery<T extends Artifact<'query'>>(
    artifact: T,
    variables: VariablesOf<T>,
  ): { data: DataOf<T> | null; stale: boolean } {
    let stale = false;

    const { data, partial } = denormalize(
      artifact.selections,
      this.#storage,
      this.#storage[RootFieldKey],
      variables as Record<string, unknown>,
      (storageKey, fieldKey) => {
        if (this.#stale.has(storageKey as string) || this.#stale.has(makeDependencyKey(storageKey, fieldKey))) {
          stale = true;
        }
      },
    );

    if (partial) {
      return { data: null, stale: false };
    }

    return { data: data as DataOf<T>, stale };
  }

  /**
   * Subscribes to cache changes for a specific query.
   * @param artifact - GraphQL document artifact.
   * @param variables - Query variables.
   * @param listener - Callback function to invoke on cache changes.
   * @returns Object containing initial data, stale status, and unsubscribe function.
   */
  subscribeQuery<T extends Artifact<'query'>>(
    artifact: T,
    variables: VariablesOf<T>,
    listener: (notification: CacheNotification) => void,
  ): { data: DataOf<T> | null; stale: boolean; subId: number; unsubscribe: () => void } {
    const id = this.#nextId++;
    const vars = variables as Record<string, unknown>;

    let stale = false;

    const traceResult = traceSelections(
      artifact.selections,
      this.#storage,
      this.#storage[RootFieldKey],
      vars,
      RootFieldKey,
      [],
      id,
    );

    for (const { depKey } of traceResult.cursors) {
      const { storageKey, fieldKey } = parseDependencyKey(depKey);
      if (this.#stale.has(storageKey as string) || this.#stale.has(makeDependencyKey(storageKey, fieldKey))) {
        stale = true;
        break;
      }
    }

    const subscription: Subscription = {
      id,
      kind: 'query',
      artifact,
      variables: vars,
      listener,
      data: traceResult.complete ? traceResult.data : null,
      stale,
      pending: [],
      cursors: new Set(traceResult.cursors.map((c) => c.entry)),
    };

    this.#subscriptions.set(id, subscription);

    for (const { depKey, entry } of traceResult.cursors) {
      this.#registry.add(depKey, entry);
    }

    if (!traceResult.complete) {
      this.#stalled.set(id, { subscription, missingDeps: traceResult.missingDeps });
    }

    const unsubscribe = () => {
      this.#registry.removeAll(subscription.cursors);
      this.#subscriptions.delete(id);
      this.#stalled.delete(id);
    };

    return {
      data: subscription.data as DataOf<T> | null,
      stale,
      subId: id,
      unsubscribe,
    };
  }

  /**
   * Reads a fragment from the cache for a specific entity.
   * @param artifact - GraphQL fragment artifact.
   * @param fragmentRef - Fragment reference containing entity key.
   * @returns Denormalized fragment data or null if not found or invalid.
   */
  readFragment<T extends Artifact<'fragment'>>(
    artifact: T,
    fragmentRef: FragmentRefs<string>,
  ): { data: DataOf<T> | null; stale: boolean } {
    const storageKey = (fragmentRef as unknown as { [FragmentRefKey]: StorageKey })[FragmentRefKey];
    const fragmentVars = getFragmentVars(fragmentRef, artifact.name);

    let stale = false;

    const value = this.#storage[storageKey];
    if (!value) {
      return { data: null, stale: false };
    }

    const { data, partial } = denormalize(
      artifact.selections,
      this.#storage,
      storageKey === RootFieldKey ? value : { [EntityLinkKey]: storageKey },
      fragmentVars,
      (sk, fieldKey) => {
        if (this.#stale.has(sk as string) || this.#stale.has(makeDependencyKey(sk, fieldKey))) {
          stale = true;
        }
      },
    );

    if (partial) {
      return { data: null, stale: false };
    }

    return { data: data as DataOf<T>, stale };
  }

  /**
   * Subscribes to cache changes for a specific fragment.
   * @param artifact - GraphQL fragment artifact.
   * @param fragmentRef - Fragment reference containing entity key.
   * @param listener - Callback function to invoke on cache changes.
   * @returns Object containing initial data, stale status, and unsubscribe function.
   */
  subscribeFragment<T extends Artifact<'fragment'>>(
    artifact: T,
    fragmentRef: FragmentRefs<string>,
    listener: (notification: CacheNotification) => void,
  ): { data: DataOf<T> | null; stale: boolean; subId: number; unsubscribe: () => void } {
    const storageKey = (fragmentRef as unknown as { [FragmentRefKey]: StorageKey })[FragmentRefKey];
    const fragmentVars = getFragmentVars(fragmentRef, artifact.name);
    const id = this.#nextId++;

    const value = storageKey === RootFieldKey ? this.#storage[RootFieldKey] : this.#storage[storageKey];
    if (!value) {
      const subscription: Subscription = {
        id,
        kind: 'fragment',
        artifact,
        variables: fragmentVars,
        listener,
        entityKey: storageKey,
        data: null,
        stale: false,
        pending: [],
        cursors: new Set(),
      };
      this.#subscriptions.set(id, subscription);
      return { data: null, stale: false, subId: id, unsubscribe: () => this.#subscriptions.delete(id) };
    }

    let stale = false;

    const denormalizeValue = storageKey === RootFieldKey ? value : value;
    const traceResult = traceSelections(
      artifact.selections,
      this.#storage,
      denormalizeValue as Record<string, unknown>,
      fragmentVars,
      storageKey,
      [],
      id,
    );

    for (const { depKey } of traceResult.cursors) {
      const { storageKey: sk, fieldKey } = parseDependencyKey(depKey);
      if (this.#stale.has(sk as string) || this.#stale.has(makeDependencyKey(sk, fieldKey))) {
        stale = true;
        break;
      }
    }

    if (!traceResult.complete) {
      const subscription: Subscription = {
        id,
        kind: 'fragment',
        artifact,
        variables: fragmentVars,
        listener,
        entityKey: storageKey,
        data: null,
        stale: false,
        pending: [],
        cursors: new Set(),
      };
      this.#subscriptions.set(id, subscription);
      return { data: null, stale: false, subId: id, unsubscribe: () => this.#subscriptions.delete(id) };
    }

    const subscription: Subscription = {
      id,
      kind: 'fragment',
      artifact,
      variables: fragmentVars,
      listener,
      entityKey: storageKey,
      data: traceResult.data,
      stale,
      pending: [],
      cursors: new Set(traceResult.cursors.map((c) => c.entry)),
    };

    this.#subscriptions.set(id, subscription);

    for (const { depKey, entry } of traceResult.cursors) {
      this.#registry.add(depKey, entry);
    }

    const unsubscribe = () => {
      this.#registry.removeAll(subscription.cursors);
      this.#subscriptions.delete(id);
      this.#stalled.delete(id);
    };

    return {
      data: traceResult.data as DataOf<T>,
      stale,
      subId: id,
      unsubscribe,
    };
  }

  readFragments<T extends Artifact<'fragment'>>(
    artifact: T,
    fragmentRefs: FragmentRefs<string>[],
  ): { data: DataOf<T>[] | null; stale: boolean } {
    const results: DataOf<T>[] = [];
    let stale = false;

    for (const ref of fragmentRefs) {
      const result = this.readFragment(artifact, ref);
      if (result.data === null) {
        return { data: null, stale: false };
      }
      if (result.stale) {
        stale = true;
      }
      results.push(result.data);
    }

    return { data: results, stale };
  }

  subscribeFragments<T extends Artifact<'fragment'>>(
    artifact: T,
    fragmentRefs: FragmentRefs<string>[],
    listener: (notification: CacheNotification) => void,
  ): () => void {
    const unsubscribes: (() => void)[] = [];

    for (const ref of fragmentRefs) {
      const { unsubscribe } = this.subscribeFragment(artifact, ref, listener);
      unsubscribes.push(unsubscribe);
    }

    return () => {
      for (const unsub of unsubscribes) {
        unsub();
      }
    };
  }

  /**
   * Writes an optimistic response to the cache.
   * @internal
   */
  writeOptimistic<T extends Artifact>(key: string, artifact: T, variables: VariablesOf<T>, data: DataOf<T>): void {
    const changes: FieldChange[] = [];

    normalize(
      this.#schemaMeta,
      artifact.selections,
      this.#storage,
      data,
      variables as Record<string, unknown>,
      (storageKey, fieldKey, oldValue, newValue) => {
        const depKey = makeDependencyKey(storageKey, fieldKey);
        this.#optimistic.record(key, depKey, oldValue as FieldValue, newValue as FieldValue);

        if (!isEqual(oldValue, newValue)) {
          changes.push({
            depKey,
            storageKey,
            fieldKey,
            oldValue: oldValue as FieldValue,
            newValue: newValue as FieldValue,
          });
        }
      },
    );

    this.#sendPatches(this.#collectPatches(changes));
  }

  /**
   * Removes an optimistic layer and notifies affected subscribers.
   * @internal
   */
  removeOptimistic(key: string): void {
    const { patches, lost } = this.#rollback(key);
    this.#sendPatches(patches);
    this.#notifyLost(lost);
  }

  /**
   * Takes an optimistic layer out of the storage, without notifying the subscribers.
   * @returns The patches to send, and the subscriptions that show a field for which the cache has no value any more. Those
   * that already waited before are not among them, because they still show their data from before that.
   */
  #rollback(key: string | undefined): { patches: Map<number, Patch[]>; lost: number[] } {
    if (key === undefined) return { patches: new Map(), lost: [] };

    const waiting = new Set(this.#stalled.keys());
    const restorations = this.#optimistic.rollback(key);

    for (const restoration of restorations) {
      const { storageKey, fieldKey, newValue } = restoration;
      const fields = this.#storage[storageKey];
      if (fields) {
        (fields as Record<string, unknown>)[fieldKey] = newValue;
      }
    }

    const patches = this.#collectPatches(restorations);
    return { patches, lost: [...this.#stalled.keys()].filter((subId) => !waiting.has(subId)) };
  }

  #notifyLost(lost: number[]): void {
    for (const subId of lost) {
      const sub = this.#subscriptions.get(subId);
      if (sub?.kind !== 'query') continue;
      this.#flush(sub);
      // A result can have brought the fields again.
      if (this.#stalled.has(subId)) sub.listener({ type: 'lost' });
    }
  }

  /**
   * Invalidates one or more cache entries and notifies affected subscribers.
   * @param targets - Cache entries to invalidate.
   */
  invalidate(...targets: InvalidateTarget[]): void {
    const affectedSubscriptions = new Set<number>();

    for (const target of targets) {
      if (target.__typename === 'Query') {
        if ('$field' in target) {
          this.#invalidateField(
            RootFieldKey,
            target.$field as string,
            target.$args as Record<string, unknown> | undefined,
            !('$args' in target),
            affectedSubscriptions,
          );
        } else {
          this.#stale.add(RootFieldKey as string);
          this.#collectAffectedSubscriptions(RootFieldKey, undefined, affectedSubscriptions);
        }
      } else {
        const entityMeta = this.#schemaMeta.entities[target.__typename];
        const keyFields = entityMeta?.keyFields;

        if (keyFields && this.#hasKeyFields(target, keyFields)) {
          const keyValues = keyFields.map((f) => (target as Record<string, unknown>)[f] as string | number);
          const entityKey = makeEntityKey(target.__typename, keyValues);

          if ('$field' in target) {
            this.#invalidateField(
              entityKey,
              target.$field as string,
              target.$args as Record<string, unknown> | undefined,
              !('$args' in target),
              affectedSubscriptions,
            );
          } else {
            this.#stale.add(entityKey);
            this.#collectAffectedSubscriptions(entityKey, undefined, affectedSubscriptions);
          }
        } else {
          const prefix = `${target.__typename}:`;
          for (const key of Object.keys(this.#storage)) {
            if (key.startsWith(prefix)) {
              const entityKey = key as EntityKey;
              if ('$field' in target) {
                this.#invalidateField(
                  entityKey,
                  target.$field as string,
                  target.$args as Record<string, unknown> | undefined,
                  !('$args' in target),
                  affectedSubscriptions,
                );
              } else {
                this.#stale.add(entityKey);
                this.#collectAffectedSubscriptions(entityKey, undefined, affectedSubscriptions);
              }
            }
          }
        }
      }
    }

    const subsToNotify: Subscription[] = [];
    for (const subId of affectedSubscriptions) {
      const sub = this.#subscriptions.get(subId);
      if (sub) {
        sub.stale = true;
        subsToNotify.push(sub);
      }
    }
    for (const sub of subsToNotify) {
      this.#flush(sub);
      if (sub.stale) {
        sub.listener({ type: 'stale' });
      }
    }
  }

  /**
   * Checks if a subscription has stale data.
   * @internal
   */
  isStale(subId: number): boolean {
    const sub = this.#subscriptions.get(subId);
    return sub?.stale ?? false;
  }

  /**
   * Drops the pending patches of a subscription. A full read of the cache has their changes already.
   * @internal
   */
  dropPending(subId: number): void {
    const sub = this.#subscriptions.get(subId);
    if (sub) {
      sub.pending = [];
    }
  }

  /**
   * Forgets the data of a subscription that shows none any more, so it gets all of it once it is complete.
   * @internal
   */
  resetData(subId: number): void {
    const sub = this.#subscriptions.get(subId);
    if (sub) sub.data = null;
  }

  /**
   * Extracts a serializable snapshot of the cache storage.
   */
  extract(): CacheSnapshot {
    return { storage: structuredClone(this.#storage) } as unknown as CacheSnapshot;
  }

  /**
   * Hydrates the cache with a previously extracted snapshot.
   */
  hydrate(snapshot: CacheSnapshot): void {
    const { storage } = snapshot as unknown as { storage: Record<string, Record<string, unknown>> };

    for (const [key, fields] of Object.entries(storage)) {
      const existing = this.#storage[key as StorageKey];
      if (existing) {
        mergeFields(existing, fields, true);
      } else {
        this.#storage[key as StorageKey] = fields as Storage[StorageKey];
      }
    }
  }

  /**
   * Clears all cache data.
   */
  clear(): void {
    this.#storage = { [RootFieldKey]: {} };
    this.#registry.clear();
    this.#subscriptions.clear();
    this.#stalled.clear();
    this.#optimistic.clear();
    this.#stale.clear();
  }

  /**
   * Sends a subscription its pending patches. A listener can change the cache while other subscriptions still wait for
   * the patches of the previous change. They have to get those before the new ones, and before a stale notification, as
   * that makes them read the cache, which has all changes already.
   */
  #flush(sub: Subscription): void {
    while (this.#subscriptions.has(sub.id)) {
      const patches = sub.pending.shift();
      if (!patches) return;
      sub.listener({ type: 'patch', patches });
    }
  }

  #collectPatches(changes: FieldChange[]): Map<number, Patch[]> {
    const allPatches = new Map<number, Patch[]>();
    if (changes.length === 0) return allPatches;

    const unstalledPatches = this.#checkStalled(changes);

    const { scalar, structural } = classifyChanges(changes);

    const { patches: scalarPatches, structural: nestedStructural } = processScalarChanges(
      scalar,
      this.#registry,
      this.#subscriptions,
      this.#storage,
    );

    // The structural patches come after the scalar ones, so they are computed from data that has those.
    for (const [subId, patches] of scalarPatches) {
      const sub = this.#subscriptions.get(subId);
      if (sub?.data === null) {
        // There is nothing to patch yet.
        scalarPatches.delete(subId);
      } else if (sub) {
        sub.data = applyPatchesImmutable(sub.data, patches);
      }
    }

    const structuralPatches = processStructuralChanges(
      [...structural, ...nestedStructural],
      this.#registry,
      this.#subscriptions,
      this.#storage,
      this.#stalled,
    );

    for (const [subId, patches] of unstalledPatches) {
      allPatches.set(subId, patches);
    }
    for (const [subId, patches] of scalarPatches) {
      if (unstalledPatches.has(subId)) continue;
      allPatches.set(subId, [...(allPatches.get(subId) ?? []), ...patches]);
    }
    for (const [subId, patches] of structuralPatches) {
      if (unstalledPatches.has(subId)) continue;
      allPatches.set(subId, [...(allPatches.get(subId) ?? []), ...patches]);
    }

    return allPatches;
  }

  #sendPatches(allPatches: Map<number, Patch[]>): void {
    for (const [subId, patches] of allPatches) {
      if (patches.length > 0) {
        this.#subscriptions.get(subId)?.pending.push(patches);
      }
    }
    for (const subId of allPatches.keys()) {
      const sub = this.#subscriptions.get(subId);
      if (sub) {
        this.#flush(sub);
      }
    }
  }

  #checkStalled(changes: FieldChange[]): Map<number, Patch[]> {
    const result = new Map<number, Patch[]>();
    const writtenDepKeys = new Set(changes.map((c) => c.depKey));

    for (const [subId, info] of this.#stalled) {
      const intersects = [...info.missingDeps].some((dep) => writtenDepKeys.has(dep));
      if (!intersects) continue;

      const sub = info.subscription;
      const rootStorageKey = sub.entityKey ?? RootFieldKey;
      const rootValue = this.#storage[rootStorageKey];
      if (!rootValue) continue;

      const traceResult = traceSelections(
        sub.artifact.selections,
        this.#storage,
        rootValue,
        sub.variables,
        rootStorageKey,
        [],
        sub.id,
      );

      replaceCursors(this.#registry, sub, traceResult);

      if (traceResult.complete) {
        this.#stalled.delete(subId);

        const patches = diffSnapshots(sub.data, traceResult.data, undefined, sub.artifact.selections);
        if (patches.length > 0) {
          sub.data = traceResult.data;
          result.set(subId, patches);
        }
      } else {
        info.missingDeps = traceResult.missingDeps;
      }
    }
    return result;
  }

  #notifyStaleCleared(
    staleClearedKeys: Set<DependencyKey>,
    entityStaleCleared: Set<StorageKey>,
    changes: FieldChange[],
  ): void {
    const changedDepKeys = new Set(changes.map((c) => c.depKey));
    const notifiedSubs = new Set<number>();

    for (const depKey of staleClearedKeys) {
      if (changedDepKeys.has(depKey)) continue;
      const entries = this.#registry.get(depKey);
      if (entries) {
        for (const entry of entries) {
          notifiedSubs.add(entry.subscriptionId);
        }
      }
    }

    for (const entityKey of entityStaleCleared) {
      this.#registry.forEachByPrefix(`${entityKey}.`, (entry) => {
        notifiedSubs.add(entry.subscriptionId);
      });
    }

    for (const subId of notifiedSubs) {
      const sub = this.#subscriptions.get(subId);
      if (sub?.stale) {
        this.#flush(sub);
        sub.stale = false;
        sub.listener({ type: 'stale' });
      }
    }
  }

  #hasKeyFields(target: Record<string, unknown>, keyFields: string[]): boolean {
    return keyFields.every((f) => f in target);
  }

  #invalidateField(
    storageKey: StorageKey,
    fieldName: string,
    args: Record<string, unknown> | undefined,
    allArgs: boolean,
    out: Set<number>,
  ): void {
    if (allArgs) {
      const fieldPrefix = `${fieldName}@`;
      const record = this.#storage[storageKey];
      if (record) {
        for (const key of Object.keys(record)) {
          if (key.startsWith(fieldPrefix)) {
            this.#stale.add(makeDependencyKey(storageKey, key as FieldKey));
          }
        }
      }
      this.#registry.forEachByPrefix(`${storageKey}.${fieldPrefix}`, (entry) => {
        out.add(entry.subscriptionId);
      });
    } else {
      const fieldKey = makeFieldKeyFromArgs(fieldName, args);
      this.#stale.add(makeDependencyKey(storageKey, fieldKey));
      this.#collectAffectedSubscriptions(storageKey, fieldKey, out);
    }
  }

  #collectAffectedSubscriptions(storageKey: StorageKey, fieldKey: FieldKey | undefined, out: Set<number>): void {
    if (fieldKey === undefined) {
      this.#registry.forEachByPrefix(`${storageKey}.`, (entry) => {
        out.add(entry.subscriptionId);
      });
    } else {
      const depKey = makeDependencyKey(storageKey, fieldKey);
      const entries = this.#registry.get(depKey);
      if (entries) {
        for (const entry of entries) {
          out.add(entry.subscriptionId);
        }
      }
    }
  }
}
