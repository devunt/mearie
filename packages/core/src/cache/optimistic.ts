import type { DependencyKey, FieldChange, FieldValue, FieldWrites, OptimisticEntry } from './types.ts';
import { isEqual, mergeFieldValue, parseDependencyKey } from './utils.ts';

const merge = (existing: FieldValue, incoming: FieldValue): FieldValue =>
  mergeFieldValue(existing, incoming, false) as FieldValue;

/**
 * Adds a write to a field. An operation can write a field in several parts.
 * @internal
 */
export const recordWrite = (
  writes: FieldWrites,
  depKey: DependencyKey,
  oldValue: FieldValue,
  newValue: FieldValue,
): void => {
  const previous = writes.get(depKey);
  writes.set(
    depKey,
    previous ? { old: previous.old, new: merge(previous.new, newValue) } : { old: oldValue, new: newValue },
  );
};

/**
 * Stack of the optimistic layers and the results that were written on top of them, in the order of the writes.
 * A layer is rolled back by repeating the later writes to its fields without it.
 * @internal
 */
export class OptimisticStack {
  #stack: OptimisticEntry[] = [];

  push(key: string, writes: FieldWrites): void {
    this.#stack.push({ key, writes });
  }

  /**
   * Adds the writes of a result, which only matter to the layers below it.
   */
  pushResult(writes: FieldWrites): void {
    if (writes.size > 0) {
      this.#stack.push({ key: null, writes });
    }
  }

  has(key: string): boolean {
    return this.#stack.some((e) => e.key === key);
  }

  /**
   * Checks if a layer has written a field.
   */
  hasWritten(depKey: DependencyKey): boolean {
    return this.#stack.some((e) => e.writes.has(depKey));
  }

  clear(): void {
    this.#stack = [];
  }

  rollback(key: string): FieldChange[] {
    const idx = this.#stack.findIndex((e) => e.key === key);
    if (idx === -1) return [];

    const entry = this.#stack[idx]!;
    this.#stack.splice(idx, 1);

    const restorations: FieldChange[] = [];

    for (const [depKey, write] of entry.writes) {
      let current = merge(write.old, write.new);
      let restored = write.old;

      for (const later of this.#stack.slice(idx)) {
        const laterWrite = later.writes.get(depKey);
        if (!laterWrite) continue;

        laterWrite.old = restored;
        current = merge(current, laterWrite.new);
        restored = merge(restored, laterWrite.new);
      }

      if (isEqual(current, restored)) continue;

      const { storageKey, fieldKey } = parseDependencyKey(depKey);
      restorations.push({ depKey, storageKey, fieldKey, oldValue: current, newValue: restored });
    }

    while (this.#stack[0]?.key === null) {
      this.#stack.shift();
    }

    return restorations;
  }
}
