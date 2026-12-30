import type { CursorEntry, DependencyKey, FieldChange, Patch, Storage, Subscription, StalledInfo } from './types.ts';
import { isEntityLink, isEntityLinkArray } from './utils.ts';
import { EntityLinkKey } from './constants.ts';
import type { CursorRegistry } from './cursor.ts';
import { findShown, replaceCursors, traceSelections } from './cursor.ts';
import { denormalize } from './denormalize.ts';
import { diffSnapshots, extractEntityKey, pathToKeyFn, type EntityArrayChange } from './diff.ts';

/**
 * @internal
 */
export const classifyChanges = (
  changes: FieldChange[],
): {
  structural: FieldChange[];
  scalar: FieldChange[];
} => {
  const structural: FieldChange[] = [];
  const scalar: FieldChange[] = [];

  for (const change of changes) {
    const { oldValue, newValue } = change;

    if (isEntityLink(oldValue) && isEntityLink(newValue) && oldValue[EntityLinkKey] === newValue[EntityLinkKey]) {
      continue;
    }

    // A rollback removes a field that did not exist before. This is not a value, so the subscription has to wait for one.
    if (
      newValue === undefined ||
      isEntityLink(oldValue) ||
      isEntityLink(newValue) ||
      isEntityLinkArray(oldValue) ||
      isEntityLinkArray(newValue)
    ) {
      structural.push(change);
    } else {
      scalar.push(change);
    }
  }

  return { structural, scalar };
};

/**
 * Joins the entries of a field that is selected several times in the same place, for example directly and in an inline
 * fragment. Its value has the fields of all of them.
 */
const joinEntries = (entries: Set<CursorEntry>): Iterable<CursorEntry> => {
  if (entries.size === 1) return entries;

  const joined = new Map<string, CursorEntry>();
  for (const entry of entries) {
    const key = `${entry.subscriptionId}\0${entry.dependency}\0${pathToKeyFn(entry.path)}`;
    const existing = joined.get(key);
    joined.set(
      key,
      existing?.selections && entry.selections
        ? {
            ...existing,
            selections: [...existing.selections, ...entry.selections],
            hasEntities: existing.hasEntities ?? entry.hasEntities,
          }
        : entry,
    );
  }
  return joined.values();
};

/**
 * Creates the patches for changed scalars and objects without a key, which are replaced as a whole.
 * An incomplete object has no patch, so a subscription keeps its previous data until the missing fields arrive.
 * The change of an object that is incomplete, or has or had entities inside, also changes what a subscription waits for
 * or depends on, and is returned in `structural`.
 * @internal
 */
export const processScalarChanges = (
  changes: FieldChange[],
  registry: CursorRegistry,
  subscriptions: Map<number, Subscription>,
  storage: Storage,
): { patches: Map<number, Patch[]>; structural: FieldChange[] } => {
  const result = new Map<number, Patch[]>();
  const structural = new Set<FieldChange>();

  for (const change of changes) {
    const entries = registry.get(change.depKey);
    if (!entries) continue;

    for (const entry of joinEntries(entries)) {
      if (entry.dependency === 'transitive' && !entry.selections) continue;

      const sub = subscriptions.get(entry.subscriptionId);
      if (!sub) continue;

      let patchValue: unknown = change.newValue;
      if (entry.selections) {
        const mergedValue = storage[change.storageKey]?.[change.fieldKey] ?? change.newValue;
        let { hasEntities } = entry;
        const onEntity = () => {
          hasEntities = true;
        };
        const { data, partial } = denormalize(entry.selections, storage, mergedValue, sub.variables, onEntity, {
          storageKey: null,
        });
        if (hasEntities || partial) structural.add(change);
        if (partial || entry.dependency === 'transitive') continue;
        patchValue = data;
      }

      const patches = result.get(entry.subscriptionId) ?? [];
      patches.push({ type: 'set', path: entry.path, value: patchValue });
      result.set(entry.subscriptionId, patches);
    }
  }

  // An object can be replaced together with a change inside it. The inner patch goes first, while its path still exists.
  for (const patches of result.values()) {
    patches.sort((a, b) => b.path.length - a.path.length);
  }

  return { patches: result, structural: [...structural] };
};

/**
 * Checks if a list can be patched. List patches find an item by its entity key, so each item needs a key of its own.
 */
const hasUniqueKeys = (value: unknown): boolean =>
  !Array.isArray(value) ||
  (value.every((item) => isEntityLink(item)) &&
    new Set(value.map((item) => extractEntityKey(item))).size === value.length);

/**
 * Creates the context for list patches. A list that is not in it is replaced as a whole.
 * @internal
 */
export const buildEntityArrayContext = (
  changes: FieldChange[],
  cursors: { depKey: DependencyKey; entry: CursorEntry }[],
): Map<string, EntityArrayChange> | undefined => {
  const result = new Map<string, EntityArrayChange>();

  for (const change of changes) {
    if (!isEntityLinkArray(change.oldValue) && !isEntityLinkArray(change.newValue)) continue;
    if (!hasUniqueKeys(change.oldValue) || !hasUniqueKeys(change.newValue)) continue;

    for (const { depKey, entry } of cursors) {
      if (depKey === change.depKey) {
        const oldArr = Array.isArray(change.oldValue) ? (change.oldValue as unknown[]) : [];
        const newArr = Array.isArray(change.newValue) ? (change.newValue as unknown[]) : [];
        const key = pathToKeyFn(entry.path);
        result.set(key, {
          oldKeys: oldArr.map((item) => extractEntityKey(item)),
          newKeys: newArr.map((item) => extractEntityKey(item)),
        });
        break;
      }
    }
  }

  return result.size > 0 ? result : undefined;
};

/**
 * @internal
 */
export const processStructuralChanges = (
  changes: FieldChange[],
  registry: CursorRegistry,
  subscriptions: Map<number, Subscription>,
  storage: Storage,
  stalled: Map<number, StalledInfo>,
): Map<number, Patch[]> => {
  const result = new Map<number, Patch[]>();
  const processedSubs = new Set<number>();
  const changedDeps = new Set(changes.map((change) => change.depKey));

  for (const change of changes) {
    const entries = registry.get(change.depKey);
    if (!entries) continue;

    for (const entry of entries) {
      const subId = entry.subscriptionId;
      if (processedSubs.has(subId)) continue;

      const sub = subscriptions.get(subId);
      if (!sub) continue;

      processedSubs.add(subId);

      const rootStorageKey = sub.entityKey ?? ('__root' as typeof import('./constants.ts').RootFieldKey);
      const rootValue = storage[rootStorageKey];
      if (!rootValue) {
        registry.removeAll(sub.cursors);
        continue;
      }

      const traceResult = traceSelections(
        sub.artifact.selections,
        storage,
        rootValue,
        sub.variables,
        rootStorageKey,
        [],
        sub.id,
      );

      // List patches start from the previous value of the field, so the subscription has to show that value. It does not
      // if the list is that of another entity, or if the subscription missed changes while it was waiting.
      const changed = stalled.has(subId) ? [] : traceResult.cursors.filter(({ depKey }) => changedDeps.has(depKey));
      const shown = findShown(registry, sub, changed);
      const shownLists = changed.filter(({ entry }) => shown.has(entry));

      replaceCursors(registry, sub, traceResult);

      if (traceResult.complete) {
        stalled.delete(subId);

        const entityArrayChanges = buildEntityArrayContext(changes, shownLists);
        const patches = diffSnapshots(sub.data, traceResult.data, entityArrayChanges, sub.artifact.selections);
        sub.data = traceResult.data;
        if (patches.length > 0) {
          result.set(subId, patches);
        }
      } else {
        stalled.set(subId, { subscription: sub, missingDeps: traceResult.missingDeps });
      }
    }
  }

  return result;
};
