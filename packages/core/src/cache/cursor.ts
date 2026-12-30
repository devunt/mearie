import type { Selection } from '@mearie/shared';
import type { CursorEntry, DependencyKey, PropertyPath, Storage, StorageKey, Subscription } from './types.ts';
import {
  makeFieldKey,
  makeDependencyKey,
  resolveArguments,
  isEntityLink,
  isNullish,
  mergeFields,
  shouldIncludeField,
} from './utils.ts';
import { EntityLinkKey, RootFieldKey, FragmentRefKey, FragmentVarsKey } from './constants.ts';
import { pathToKeyFn } from './diff.ts';

const inlineFragmentMatches = (
  selection: Selection,
  typename: unknown,
): selection is Extract<Selection, { kind: 'InlineFragment' }> =>
  selection.kind === 'InlineFragment' && (selection.on === undefined || selection.on === typename);

/**
 * Reverse index mapping dependency keys to cursor entries.
 * @internal
 */
export class CursorRegistry {
  #index = new Map<DependencyKey, Set<CursorEntry>>();

  add(depKey: DependencyKey, entry: CursorEntry): void {
    let set = this.#index.get(depKey);
    if (!set) {
      set = new Set();
      this.#index.set(depKey, set);
    }
    set.add(entry);
  }

  get(depKey: DependencyKey): Set<CursorEntry> | undefined {
    return this.#index.get(depKey);
  }

  remove(depKey: DependencyKey, entry: CursorEntry): void {
    const set = this.#index.get(depKey);
    if (set) {
      set.delete(entry);
      if (set.size === 0) {
        this.#index.delete(depKey);
      }
    }
  }

  removeAll(cursors: Set<CursorEntry>): void {
    for (const [depKey, set] of this.#index) {
      for (const entry of set) {
        if (cursors.has(entry)) {
          set.delete(entry);
        }
      }
      if (set.size === 0) {
        this.#index.delete(depKey);
      }
    }
  }

  forEachByPrefix(prefix: string, callback: (entry: CursorEntry) => void): void {
    for (const [depKey, set] of this.#index) {
      if ((depKey as string).startsWith(prefix)) {
        for (const entry of set) {
          callback(entry);
        }
      }
    }
  }

  clear(): void {
    this.#index.clear();
  }
}

/**
 * Result of tracing selections against the storage.
 * @internal
 */
export type TraceResult = {
  complete: boolean;
  cursors: { depKey: DependencyKey; entry: CursorEntry }[];
  missingDeps: Set<DependencyKey>;
  data: unknown;
};

const typenameFieldKey = makeFieldKey({ kind: 'Field', name: '__typename', type: 'String' }, {});

/**
 * Walks selections against storage to produce cursor entries, check completeness,
 * and build denormalized data.
 * @internal
 */
export const traceSelections = (
  selections: readonly Selection[],
  storage: Storage,
  value: Record<string, unknown>,
  variables: Record<string, unknown>,
  storageKey: StorageKey,
  basePath: PropertyPath,
  subscriptionId: number,
): TraceResult => {
  const cursors: { depKey: DependencyKey; entry: CursorEntry }[] = [];
  const missingDeps = new Set<DependencyKey>();
  let complete = true;

  const traceFragmentSpread = (
    selection: Selection & { kind: 'FragmentSpread' },
    refKey: StorageKey,
    value: Record<string, unknown>,
    traceKey: StorageKey,
    fields: Record<string, unknown>,
    path: PropertyPath,
  ): void => {
    fields[FragmentRefKey] = refKey;
    const merged = selection.args ? { ...variables, ...resolveArguments(selection.args, variables) } : { ...variables };
    const existing = fields[FragmentVarsKey] as Record<string, Record<string, unknown>> | undefined;
    fields[FragmentVarsKey] = { ...existing, [selection.name]: merged };

    const inner = traceSelections(selection.selections, storage, value, variables, traceKey, path, subscriptionId);
    for (const cursor of inner.cursors) {
      cursors.push({
        depKey: cursor.depKey,
        entry: cursor.entry.dependency === 'transitive' ? cursor.entry : { ...cursor.entry, dependency: 'transitive' },
      });
    }
    if (!inner.complete) {
      complete = false;
      for (const dep of inner.missingDeps) {
        missingDeps.add(dep);
      }
    }
  };

  const traceField = (
    sk: StorageKey | null,
    sels: readonly Selection[],
    val: unknown,
    path: PropertyPath,
    trackCursors: boolean,
    // The field of a record that holds the value, if the value is not a record itself.
    holder?: DependencyKey,
  ): unknown => {
    if (isNullish(val)) {
      return val;
    }

    if (Array.isArray(val)) {
      return val.map((item: unknown, i: number) => traceField(sk, sels, item, [...path, i], trackCursors, holder));
    }

    const data = val as Record<string, unknown>;

    if (isEntityLink(data)) {
      const entityKey = data[EntityLinkKey];
      const entity = storage[entityKey];

      if (!entity) {
        if (trackCursors) {
          const depKey = makeDependencyKey(entityKey, typenameFieldKey);
          missingDeps.add(depKey);
        }
        complete = false;
        return null;
      }

      return traceField(entityKey, sels, entity, path, trackCursors);
    }

    const fields: Record<string, unknown> = {};

    for (const selection of sels) {
      if (selection.kind === 'Field') {
        if (!shouldIncludeField(selection.directives, variables)) continue;

        const fieldKey = makeFieldKey(selection, variables);
        const fieldValue = data[fieldKey];
        const fieldPath = [...path, selection.alias ?? selection.name];

        const depKey = sk === null ? holder : makeDependencyKey(sk, fieldKey);
        let entry: CursorEntry | undefined;

        if (sk !== null && depKey && trackCursors) {
          entry = {
            subscriptionId,
            path: fieldPath,
            dependency: 'direct',
            ...(selection.selections && { selections: selection.selections }),
          };
          cursors.push({ depKey, entry });
        }

        if (fieldValue === undefined) {
          if (depKey) {
            missingDeps.add(depKey);
          }
          complete = false;
          continue;
        }

        const name = selection.alias ?? selection.name;
        const cursorCount = cursors.length;
        const resolvedValue = selection.selections
          ? traceField(null, selection.selections, fieldValue, fieldPath, trackCursors, depKey)
          : fieldValue;
        if (entry && cursors.length > cursorCount) {
          entry.hasEntities = true;
        }

        if (name in fields) {
          mergeFields(fields, { [name]: resolvedValue }, true);
        } else {
          fields[name] = resolvedValue;
        }
      } else if (selection.kind === 'FragmentSpread') {
        if (sk !== null && sk !== RootFieldKey) {
          traceFragmentSpread(selection, sk, storage[sk] as Record<string, unknown>, sk, fields, path);
        } else if (sk === RootFieldKey) {
          traceFragmentSpread(selection, RootFieldKey, storage[RootFieldKey], RootFieldKey, fields, path);
        } else {
          mergeFields(fields, traceField(sk, selection.selections, val, path, trackCursors, holder), true);
        }
      } else if (inlineFragmentMatches(selection, data[typenameFieldKey])) {
        mergeFields(fields, traceField(sk, selection.selections, val, path, trackCursors, holder), true);
      }
    }

    return fields;
  };

  const data = traceField(storageKey, selections, value, basePath, true);

  return { complete, cursors, missingDeps, data };
};

type Cursors = TraceResult['cursors'];

const makeCursorKey = (depKey: DependencyKey, { path }: CursorEntry): string => `${depKey}\0${pathToKeyFn(path)}`;

const groupSelections = (cursors: Cursors): Map<string, Set<CursorEntry['selections']>> => {
  const groups = new Map<string, Set<CursorEntry['selections']>>();
  for (const { depKey, entry } of cursors) {
    if (entry.dependency === 'transitive') continue;
    const key = makeCursorKey(depKey, entry);
    const group = groups.get(key);
    if (group) {
      group.add(entry.selections);
    } else {
      groups.set(key, new Set([entry.selections]));
    }
  }
  return groups;
};

/**
 * Finds the traced entries whose field a subscription shows at the same path of its data and with the same selections.
 * An object of another type can have the field at that path, too, but with other fields inside. If the subscription shows
 * several selections of the field there, for example directly and in a fragment on a type, all of them have to be traced.
 * @internal
 */
export const findShown = (registry: CursorRegistry, sub: Subscription, traced: Cursors): Set<CursorEntry> => {
  const previous: Cursors = [];
  for (const depKey of new Set(traced.map((cursor) => cursor.depKey))) {
    for (const entry of registry.get(depKey) ?? []) {
      if (sub.cursors.has(entry)) previous.push({ depKey, entry });
    }
  }

  const shownSelections = groupSelections(previous);
  const tracedSelections = groupSelections(traced);

  const shown = new Set<CursorEntry>();
  for (const { depKey, entry } of traced) {
    if (entry.dependency === 'transitive') continue;
    const key = makeCursorKey(depKey, entry);
    const group = shownSelections.get(key);
    if (group?.has(entry.selections) && [...group].every((selections) => tracedSelections.get(key)?.has(selections))) {
      shown.add(entry);
    }
  }
  return shown;
};

/**
 * Replaces the cursors of a subscription with those of a new trace.
 * If the trace is incomplete, the subscription keeps showing its previous data. A field that is not a part of that data
 * must not send patches, so its cursor is only used to find the subscription.
 * @internal
 */
export const replaceCursors = (registry: CursorRegistry, sub: Subscription, trace: TraceResult): void => {
  let { cursors } = trace;
  if (!trace.complete) {
    const shown = findShown(registry, sub, cursors);
    cursors = cursors.map(({ depKey, entry }) =>
      shown.has(entry) ? { depKey, entry } : { depKey, entry: { ...entry, dependency: 'transitive' } },
    );
  }

  registry.removeAll(sub.cursors);
  sub.cursors = new Set(cursors.map(({ entry }) => entry));
  for (const { depKey, entry } of cursors) {
    registry.add(depKey, entry);
  }
};
