import type { Patch } from '@mearie/core';
import { applyPatchesMutable, getPath } from '@mearie/core';

// A swap writes twice, and a sync watcher would run in between. Vue runs watchers only after a whole splice.
const toSingleWrite = (data: unknown, patch: Patch): Patch => {
  if (patch.type !== 'swap') return patch;
  const start = Math.min(patch.i, patch.j);
  const items = (getPath(data, patch.path) as unknown[]).slice(start, Math.max(patch.i, patch.j) + 1);
  [items[0], items[items.length - 1]] = [items.at(-1), items[0]];
  return { type: 'splice', path: patch.path, index: start, deleteCount: items.length, items };
};

/**
 * Applies patches to reactive data in place, in the order in which they arrive.
 *
 * A `flush: 'sync'` watcher runs between two patches. If it changes the cache, newer patches arrive before the older
 * update is complete. The rest of the older one is then applied first, so that the newer values win and the watcher
 * sees its own change.
 * @returns A function like `applyPatchesMutable`.
 */
export const createPatcher = () => {
  let target: unknown;
  let queue: Patch[] = [];

  return <T>(data: T, patches: Patch[]): T | null | undefined => {
    // Patches that are left for other data belong to a result that has been replaced.
    queue = data === target ? [...queue, ...patches] : [...patches];
    target = data;

    let root: unknown;
    let patch: Patch | undefined;
    // A call from a watcher empties the queue, which also ends this loop.
    while ((patch = queue.shift())) {
      const current = root ?? data;
      const next = applyPatchesMutable(current, [toSingleWrite(current, patch)]);
      if (next !== undefined) root = next;
    }
    return root as T | null | undefined;
  };
};
