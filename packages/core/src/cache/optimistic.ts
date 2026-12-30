import type { DependencyKey, FieldChange, FieldValue, OptimisticField } from './types.ts';
import { isEqual, mergeFieldValue, parseDependencyKey } from './utils.ts';

const replay = ({ base, writes }: OptimisticField): FieldValue => {
  let value = base;
  for (const write of writes) {
    value = mergeFieldValue(value, write.value, false) as FieldValue;
  }
  return value;
};

/**
 * Tracks the fields that open optimistic layers have written. Each has its value from before the first layer and the
 * writes since then, of layers and of results, so a layer is rolled back by repeating the writes without its own.
 * @internal
 */
export class OptimisticStack {
  #fields = new Map<DependencyKey, OptimisticField>();

  /**
   * Records a write to a field.
   * @param key - The key of the layer, or null for a result, which only matters if a layer has written the field.
   * @param depKey - The field.
   * @param oldValue - The value of the field before the write.
   * @param value - The value that is merged into the field.
   */
  record(key: string | null, depKey: DependencyKey, oldValue: FieldValue, value: FieldValue): void {
    let field = this.#fields.get(depKey);
    if (!field) {
      if (key === null) return;
      field = { base: oldValue, writes: [] };
      this.#fields.set(depKey, field);
    }
    field.writes.push({ key, value });
  }

  clear(): void {
    this.#fields.clear();
  }

  rollback(key: string): FieldChange[] {
    const restorations: FieldChange[] = [];

    for (const [depKey, field] of this.#fields) {
      const writes = field.writes.filter((write) => write.key !== key);
      if (writes.length === field.writes.length) continue;

      const oldValue = replay(field);
      field.writes = writes;
      const newValue = replay(field);

      if (!isEqual(oldValue, newValue)) {
        restorations.push({ depKey, ...parseDependencyKey(depKey), oldValue, newValue });
      }

      // Results below the oldest layer that is left can no longer change places with a layer. Without this, a field that
      // always has an open layer would keep all of its results, and every rollback would repeat them.
      while (writes[0]?.key === null) {
        field.base = mergeFieldValue(field.base, writes.shift()!.value, false) as FieldValue;
      }

      if (writes.length === 0) {
        this.#fields.delete(depKey);
      }
    }

    return restorations;
  }
}
