import { toRaw } from 'vue';
import type { Patch } from '@mearie/core';
import { applyPatchesMutable, getPath } from '@mearie/core';

const isSameList = (a: Patch, b: Patch) =>
  b.type !== 'set' && a.path.length === b.path.length && a.path.every((key, i) => key === b.path[i]);

/**
 * Applies patches of one list with a single splice. The cache sends a patch for each item that is added or moved, and
 * a sync watcher must not see the list in between. Vue 3.4 and later runs watchers only after a whole splice.
 */
const patchList = (data: unknown, patches: Patch[]) => {
  const list = getPath(data, patches[0]!.path) as unknown[];
  const before = toRaw(list);
  const after = [...before];
  applyPatchesMutable(
    after,
    patches.map((patch) => ({ ...patch, path: [] })),
  );

  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  const rest = Math.min(before.length, after.length) - start;
  while (end < rest && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;

  list.splice(start, before.length - start - end, ...after.slice(start, after.length - end));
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
      if (patch.type === 'set') {
        const next = applyPatchesMutable(current, [patch]);
        if (next !== undefined) root = next;
        continue;
      }

      let count = 0;
      while (count < queue.length && isSameList(patch, queue[count]!)) count++;
      patchList(current, [patch, ...queue.splice(0, count)]);
    }
    return root as T | null | undefined;
  };
};
