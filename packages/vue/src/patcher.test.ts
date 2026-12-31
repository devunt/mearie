import { describe, it, expect } from 'vitest';
import { reactive, watch } from 'vue';
import type { Patch } from '@mearie/core';
import { applyPatchesMutable } from '@mearie/core';
import { createPatcher } from './patcher.ts';

const set = (path: (string | number)[], value: unknown): Patch => ({ type: 'set', path, value });

describe('createPatcher', () => {
  it('should let a sync watcher see its own change', () => {
    const patch = createPatcher();
    const data = reactive({ items: [] as { read: boolean }[], unread: 0 });
    let writes = 0;
    watch(
      () => data.items.length,
      () => {
        for (let i = 0; i < data.items.length; i++) {
          if (data.items[i]!.read) continue;
          writes++;
          patch(data, [set(['items', i, 'read'], true), set(['unread'], data.unread - 1)]);
        }
      },
      { flush: 'sync' },
    );

    // The cache sends one splice for each new item.
    const add = (index: number): Patch => ({
      type: 'splice',
      path: ['items'],
      index,
      deleteCount: 0,
      items: [{ read: false }],
    });
    patch(data, [set(['unread'], 3), add(0), add(1), add(2)]);

    expect(writes).toBe(3);
    expect(data.unread).toBe(0);
  });

  it('should complete a swap before a sync watcher runs', () => {
    const patch = createPatcher();
    const data = reactive({ items: [1, 2, 3, 4] });
    const seen: number[][] = [];
    watch(
      () => [...data.items],
      (items) => {
        seen.push(items);
        if (seen.length === 1) patch(data, [{ type: 'splice', path: ['items'], index: 0, deleteCount: 1, items: [] }]);
      },
      { flush: 'sync' },
    );

    patch(data, [{ type: 'swap', path: ['items'], i: 3, j: 1 }]);

    expect(seen).toEqual([
      [1, 4, 3, 2],
      [4, 3, 2],
    ]);
  });

  it('should apply later patches to a new root', () => {
    const data = reactive({ name: 'old' });

    expect(createPatcher()(data, [set([], { name: 'new' }), set(['name'], 'newer')])).toEqual({ name: 'newer' });
    expect(data).toEqual({ name: 'old' });
  });

  it('should apply the remaining patches with the next update when one throws', () => {
    const patch = createPatcher();
    const data = reactive({ a: 0, b: 0, c: 0 });

    expect(() => patch(data, [set(['a'], 1), set(['missing', 'x'], 1), set(['b'], 1)])).toThrow();
    patch(data, [set(['c'], 1)]);

    expect(data).toEqual({ a: 1, b: 1, c: 1 });
  });

  it('should give the same list as the patches alone for any order of updates', () => {
    let seed = 1;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;

    for (let round = 0; round < 300; round++) {
      const expected = { items: [0, 1, 2, 3, 4, 5], n: 0 };
      const data = reactive({ items: [...expected.items], n: 0 });
      const patch = createPatcher();
      // Makes an update for the state after all earlier updates, as the cache does.
      const update = () => {
        const patches: Patch[] = [];
        for (let i = 0; i < 3; i++) {
          const length = expected.items.length;
          const next: Patch =
            length > 1 && random(2)
              ? { type: 'swap', path: ['items'], i: random(length), j: random(length) }
              : { type: 'splice', path: ['items'], index: random(length + 1), deleteCount: random(2), items: [seed] };
          applyPatchesMutable(expected, [next]);
          patches.push(next);
        }
        const last = set(['n'], seed);
        applyPatchesMutable(expected, [last]);
        patch(data, [...patches, last]);
      };
      let nested = 0;
      watch(
        () => [data.items.join(','), data.n],
        () => {
          if (nested++ < 4) update();
        },
        { flush: 'sync' },
      );

      update();

      expect(data).toEqual(expected);
    }
  });
});
