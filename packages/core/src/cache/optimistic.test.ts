import { describe, it, expect } from 'vitest';
import { OptimisticStack } from './optimistic.ts';
import type { DependencyKey, FieldValue } from './types.ts';

const dk = (storageKey: string, fieldName: string): DependencyKey => `${storageKey}.${fieldName}@{}` as DependencyKey;

type Write = [DependencyKey, { old: FieldValue; new: FieldValue }];

const push = (stack: OptimisticStack, key: string | null, writes: Write[]): void => {
  for (const [depKey, write] of writes) {
    stack.record(key, depKey, write.old, write.new);
  }
};

describe('OptimisticStack', () => {
  it('rollback restores old values for single entry', () => {
    const stack = new OptimisticStack();
    push(stack, 'mutation-1', [[dk('User:1', 'name'), { old: 'Alice', new: 'Bob' }]]);

    const restorations = stack.rollback('mutation-1');
    expect(restorations).toHaveLength(1);
    expect(restorations[0]).toMatchObject({
      depKey: dk('User:1', 'name'),
      oldValue: 'Bob',
      newValue: 'Alice',
    });
    expect(stack.rollback('mutation-1')).toEqual([]);
  });

  it('rollback skips fields overwritten by later entries', () => {
    const stack = new OptimisticStack();

    const layers: [string, Write[]][] = [
      ['A', [[dk('User:1', 'name'), { old: 'Alice', new: 'Bob' }]]],
      ['B', [[dk('User:1', 'name'), { old: 'Bob', new: 'Charlie' }]]],
    ];
    for (const [key, writes] of layers) push(stack, key, writes);

    const restorationsA = stack.rollback('A');
    expect(restorationsA).toHaveLength(0);

    const restorationsB = stack.rollback('B');
    expect(restorationsB).toHaveLength(1);
    expect(restorationsB[0]).toMatchObject({
      depKey: dk('User:1', 'name'),
      newValue: 'Alice',
    });
  });

  it('rollback returns correct values with earlier entry still active', () => {
    const stack = new OptimisticStack();

    const layers: [string, Write[]][] = [
      [
        'A',
        [
          [dk('User:1', 'name'), { old: 'Alice', new: 'Bob' }],
          [dk('User:1', 'age'), { old: 25, new: 30 }],
        ],
      ],
      ['B', [[dk('User:1', 'name'), { old: 'Bob', new: 'Charlie' }]]],
    ];
    for (const [key, writes] of layers) push(stack, key, writes);

    const restorationsB = stack.rollback('B');
    expect(restorationsB).toHaveLength(1);
    expect(restorationsB[0]).toMatchObject({
      depKey: dk('User:1', 'name'),
      newValue: 'Bob',
    });
  });

  it('rollback of non-existent key returns empty', () => {
    const stack = new OptimisticStack();
    const restorations = stack.rollback('nonexistent');
    expect(restorations).toHaveLength(0);
  });

  it('multiple fields across entries', () => {
    const stack = new OptimisticStack();
    push(stack, 'A', [
      [dk('User:1', 'name'), { old: 'Alice', new: 'Bob' }],
      [dk('User:1', 'email'), { old: 'alice@test.com', new: 'bob@test.com' }],
    ]);

    const restorations = stack.rollback('A');
    expect(restorations).toHaveLength(2);
  });

  it('three-layer rollback with shared and unique fields', () => {
    const stack = new OptimisticStack();

    const layers: [string, Write[]][] = [
      ['A', [[dk('User:1', 'name'), { old: 'Alice', new: 'Bob' }]]],
      [
        'B',
        [
          [dk('User:1', 'name'), { old: 'Bob', new: 'Charlie' }],
          [dk('User:1', 'email'), { old: 'a@x', new: 'b@x' }],
        ],
      ],
      ['C', [[dk('User:1', 'name'), { old: 'Charlie', new: 'Dave' }]]],
    ];
    for (const [key, writes] of layers) push(stack, key, writes);

    const restorationsB = stack.rollback('B');
    expect(restorationsB).toHaveLength(1);
    expect(restorationsB[0]).toMatchObject({
      depKey: dk('User:1', 'email'),
      oldValue: 'b@x',
      newValue: 'a@x',
    });

    const restorationsC = stack.rollback('C');
    expect(restorationsC).toHaveLength(1);
    expect(restorationsC[0]).toMatchObject({
      depKey: dk('User:1', 'name'),
      oldValue: 'Dave',
      newValue: 'Bob',
    });
  });

  it('rollback removes all writes of a key', () => {
    const stack = new OptimisticStack();
    push(stack, 'mutation-1', [[dk('User:1', 'name'), { old: 'Alice', new: 'Bob' }]]);
    push(stack, 'mutation-1', [
      [dk('User:1', 'name'), { old: 'Bob', new: 'Carol' }],
      [dk('User:1', 'email'), { old: 'a@x', new: 'b@x' }],
    ]);

    expect(stack.rollback('mutation-1')).toMatchObject([
      { depKey: dk('User:1', 'name'), oldValue: 'Carol', newValue: 'Alice' },
      { depKey: dk('User:1', 'email'), oldValue: 'b@x', newValue: 'a@x' },
    ]);
    expect(stack.rollback('mutation-1')).toEqual([]);
  });

  it('ignores a result for a field that no layer has written', () => {
    const stack = new OptimisticStack();
    const name = dk('User:1', 'name');
    push(stack, 'other', [[dk('User:1', 'email'), { old: 'a@x', new: 'b@x' }]]);

    push(stack, null, [[name, { old: 'Alice', new: 'Bob' }]]);
    push(stack, 'A', [[name, { old: 'Carol', new: 'Dave' }]]);

    expect(stack.rollback('A')).toMatchObject([{ oldValue: 'Dave', newValue: 'Carol' }]);
  });

  it('forgets the results of a field after its last layer is gone', () => {
    const stack = new OptimisticStack();
    const name = dk('User:1', 'name');
    push(stack, 'other', [[dk('User:1', 'email'), { old: 'a@x', new: 'b@x' }]]);
    push(stack, 'A', [[name, { old: 'Alice', new: 'Bob' }]]);
    push(stack, null, [[name, { old: 'Bob', new: 'Carol' }]]);
    expect(stack.rollback('A')).toEqual([]);

    push(stack, 'B', [[name, { old: 'Dave', new: 'Erin' }]]);

    expect(stack.rollback('B')).toMatchObject([{ oldValue: 'Erin', newValue: 'Dave' }]);
  });
});
