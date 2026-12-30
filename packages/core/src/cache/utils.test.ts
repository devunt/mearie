import { describe, it, expect } from 'vitest';
import {
  makeEntityKey,
  makeFieldKey,
  makeFieldKeyFromArgs,
  resolveArguments,
  isEntityLink,
  isFragmentRefArray,
  isEntityLinkArray,
  isEntityLinkArrayEqual,
  markNormalized,
  mergeFields,
} from './utils.ts';
import { EntityLinkKey, FragmentRefKey } from './constants.ts';
import type { FieldSelection, FragmentRefs } from '@mearie/shared';

describe('makeEntityKey', () => {
  it('should create key with single value', () => {
    const key = makeEntityKey('User', ['1']);
    expect(key).toBe('User:1');
  });

  it('should create key with multiple values in order', () => {
    const key = makeEntityKey('Comment', ['post-123', 'comment-456']);
    expect(key).toBe('Comment:post-123:comment-456');
  });

  it('should handle numeric values', () => {
    const key = makeEntityKey('User', [123]);
    expect(key).toBe('User:123');
  });

  it('should handle falsy values', () => {
    expect(makeEntityKey('User', [0])).toBe('User:0');
    expect(makeEntityKey('User', [false])).toBe('User:false');
    expect(makeEntityKey('User', [''])).toBe('User:');
  });

  it('should handle null and undefined as empty string', () => {
    expect(makeEntityKey('User', [null])).toBe('User:');
    expect(makeEntityKey('User', [undefined])).toBe('User:');
  });

  it('should handle partial key values', () => {
    const key = makeEntityKey('Comment', ['post-1', undefined]);
    expect(key).toBe('Comment:post-1:');
  });

  it('should preserve key field order', () => {
    const key1 = makeEntityKey('Comment', ['a', 'b']);
    const key2 = makeEntityKey('Comment', ['b', 'a']);
    expect(key1).not.toBe(key2);
    expect(key1).toBe('Comment:a:b');
    expect(key2).toBe('Comment:b:a');
  });
});

describe('resolveArguments', () => {
  it('should resolve literal arguments', () => {
    const args = {
      limit: { kind: 'literal' as const, value: 10 },
      offset: { kind: 'literal' as const, value: 0 },
    };

    const resolved = resolveArguments(args, {});

    expect(resolved).toEqual({
      limit: 10,
      offset: 0,
    });
  });

  it('should resolve variable arguments', () => {
    const args = {
      limit: { kind: 'variable' as const, name: 'limit' },
      offset: { kind: 'variable' as const, name: 'offset' },
    };

    const resolved = resolveArguments(args, { limit: 10, offset: 5 });

    expect(resolved).toEqual({
      limit: 10,
      offset: 5,
    });
  });

  it('should resolve mixed literal and variable arguments', () => {
    const args = {
      limit: { kind: 'literal' as const, value: 10 },
      offset: { kind: 'variable' as const, name: 'offset' },
      status: { kind: 'literal' as const, value: 'published' },
    };

    const resolved = resolveArguments(args, { offset: 5 });

    expect(resolved).toEqual({
      limit: 10,
      offset: 5,
      status: 'published',
    });
  });

  it('should handle undefined variable value', () => {
    const args = {
      limit: { kind: 'variable' as const, name: 'limit' },
    };

    const resolved = resolveArguments(args, { limit: undefined });

    expect(resolved).toEqual({
      limit: undefined,
    });
  });

  it('should handle missing variable', () => {
    const args = {
      limit: { kind: 'variable' as const, name: 'limit' },
    };

    const resolved = resolveArguments(args, {});

    expect(resolved).toEqual({
      limit: undefined,
    });
  });
});

describe('makeFieldKey', () => {
  it('should create key without arguments', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'user',
      type: 'User',
    };

    const key = makeFieldKey(selection, {});

    expect(key).toBe('user@{}');
  });

  it('should create key with literal arguments', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'posts',
      type: 'Post',
      args: {
        limit: { kind: 'literal', value: 10 },
        offset: { kind: 'literal', value: 0 },
      },
    };

    const key = makeFieldKey(selection, {});

    expect(key).toBe('posts@{"limit":10,"offset":0}');
  });

  it('should create key with alphabetically sorted arguments', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'posts',
      type: 'Post',
      args: {
        zLimit: { kind: 'literal', value: 10 },
        aOffset: { kind: 'literal', value: 0 },
        mFilter: { kind: 'literal', value: 'active' },
      },
    };

    const key = makeFieldKey(selection, {});

    expect(key).toBe('posts@{"aOffset":0,"mFilter":"active","zLimit":10}');
  });

  it('should create key with variable arguments', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'posts',
      type: 'Post',
      args: {
        limit: { kind: 'variable', name: 'limit' },
        offset: { kind: 'variable', name: 'offset' },
      },
    };

    const key = makeFieldKey(selection, { limit: 10, offset: 5 });

    expect(key).toBe('posts@{"limit":10,"offset":5}');
  });

  it('should create key with mixed literal and variable arguments', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'posts',
      type: 'Post',
      args: {
        limit: { kind: 'literal', value: 10 },
        offset: { kind: 'variable', name: 'offset' },
        status: { kind: 'literal', value: 'published' },
      },
    };

    const key = makeFieldKey(selection, { offset: 5 });

    expect(key).toBe('posts@{"limit":10,"offset":5,"status":"published"}');
  });

  it('should use field name, not alias', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'posts',
      type: 'Post',
      alias: 'myPosts',
      args: {
        limit: { kind: 'literal', value: 5 },
      },
    };

    const key = makeFieldKey(selection, {});

    expect(key).toBe('posts@{"limit":5}');
  });

  it('should handle complex argument values', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'posts',
      type: 'Post',
      args: {
        filter: {
          kind: 'literal',
          value: { status: 'published', tags: ['typescript', 'graphql'] },
        },
      },
    };

    const key = makeFieldKey(selection, {});

    expect(key).toBe('posts@{"filter":{"status":"published","tags":["typescript","graphql"]}}');
  });

  it('should handle null argument value', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'posts',
      type: 'Post',
      args: {
        limit: { kind: 'literal', value: null },
      },
    };

    const key = makeFieldKey(selection, {});

    expect(key).toBe('posts@{"limit":null}');
  });

  it('should handle undefined variable value', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'posts',
      type: 'Post',
      args: {
        limit: { kind: 'variable', name: 'limit' },
      },
    };

    const key = makeFieldKey(selection, { limit: undefined });

    expect(key).toBe('posts@{}');
  });

  it('should handle falsy argument values', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'posts',
      type: 'Post',
      args: {
        limit: { kind: 'literal', value: 0 },
        active: { kind: 'literal', value: false },
        search: { kind: 'literal', value: '' },
      },
    };

    const key = makeFieldKey(selection, {});

    expect(key).toBe('posts@{"active":false,"limit":0,"search":""}');
  });
});

describe('makeFieldKeyFromArgs', () => {
  it('should return field@{} when no args provided', () => {
    expect(makeFieldKeyFromArgs('user')).toBe('user@{}');
  });

  it('should return field@{} when args is empty object', () => {
    expect(makeFieldKeyFromArgs('user', {})).toBe('user@{}');
  });

  it('should return field@{stringified args} when args provided', () => {
    expect(makeFieldKeyFromArgs('posts', { limit: 10, offset: 0 })).toBe('posts@{"limit":10,"offset":0}');
  });

  it('should match output of makeFieldKey for equivalent inputs', () => {
    const selection: FieldSelection = {
      kind: 'Field',
      name: 'posts',
      type: 'Post',
      args: {
        limit: { kind: 'literal', value: 10 },
        offset: { kind: 'literal', value: 5 },
      },
    };

    const fromMakeFieldKey = makeFieldKey(selection, {});
    const fromMakeFieldKeyFromArgs = makeFieldKeyFromArgs('posts', { limit: 10, offset: 5 });

    expect(fromMakeFieldKeyFromArgs).toBe(fromMakeFieldKey);
  });
});

describe('isEntityLink', () => {
  it('should return true for entity link', () => {
    const link = { [EntityLinkKey]: 'User:1' };
    expect(isEntityLink(link)).toBe(true);
  });

  it('should return false for regular object', () => {
    expect(isEntityLink({ id: '1', name: 'Alice' })).toBe(false);
  });

  it('should return false for null', () => {
    expect(isEntityLink(null)).toBe(false);
  });

  it('should return false for undefined', () => {
    // eslint-disable-next-line unicorn/no-useless-undefined
    expect(isEntityLink(undefined)).toBe(false);
  });

  it('should return false for primitives', () => {
    expect(isEntityLink('User:1')).toBe(false);
    expect(isEntityLink(123)).toBe(false);
    expect(isEntityLink(true)).toBe(false);
  });

  it('should return false for arrays', () => {
    expect(isEntityLink([])).toBe(false);
    expect(isEntityLink([{ [EntityLinkKey]: 'User:1' }])).toBe(false);
  });
});

describe('isFragmentRefArray', () => {
  it('should return true for array with single fragment ref', () => {
    const ref = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
    expect(isFragmentRefArray([ref])).toBe(true);
  });

  it('should return true for array with multiple fragment refs', () => {
    const ref1 = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
    const ref2 = { [FragmentRefKey]: 'User:2' } as unknown as FragmentRefs<string>;
    expect(isFragmentRefArray([ref1, ref2])).toBe(true);
  });

  it('should return false for empty array', () => {
    expect(isFragmentRefArray([])).toBe(false);
  });

  it('should return false for a single fragment ref', () => {
    const ref = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
    expect(isFragmentRefArray(ref)).toBe(false);
  });

  it('should return false for array of plain objects', () => {
    expect(isFragmentRefArray([{ id: '1' }])).toBe(false);
  });

  it('should return false for null', () => {
    expect(isFragmentRefArray(null)).toBe(false);
  });

  it('should return false for primitives', () => {
    expect(isFragmentRefArray('User:1')).toBe(false);
    expect(isFragmentRefArray(123)).toBe(false);
  });
});

describe('isEntityLinkArray', () => {
  it('should return false for empty array', () => {
    expect(isEntityLinkArray([])).toBe(false);
  });

  it('should return true for entity link array', () => {
    expect(isEntityLinkArray([{ [EntityLinkKey]: 'User:1' }, { [EntityLinkKey]: 'User:2' }])).toBe(true);
  });

  it('should return false for scalar string array', () => {
    expect(isEntityLinkArray(['a', 'b'])).toBe(false);
  });

  it('should return false for number array', () => {
    expect(isEntityLinkArray([1, 2, 3])).toBe(false);
  });

  it('should return false for boolean array', () => {
    expect(isEntityLinkArray([true, false])).toBe(false);
  });

  it('should return true for null-containing entity array', () => {
    expect(isEntityLinkArray([null, { [EntityLinkKey]: 'User:1' }, null])).toBe(true);
  });

  it('should return false for all-null array', () => {
    expect(isEntityLinkArray([null, null])).toBe(false);
  });

  it('should return true for nested entity link array', () => {
    expect(isEntityLinkArray([[{ [EntityLinkKey]: 'User:1' }]])).toBe(true);
  });

  it('should return true for double-nested entity link array', () => {
    expect(isEntityLinkArray([[[{ [EntityLinkKey]: 'User:1' }]]])).toBe(true);
  });

  it('should return false for non-entity object array', () => {
    expect(isEntityLinkArray([{ name: 'foo' }])).toBe(false);
  });

  it('should return true for single entity link element', () => {
    expect(isEntityLinkArray([{ [EntityLinkKey]: 'User:1' }])).toBe(true);
  });

  it('should return true for undefined-containing entity array', () => {
    expect(isEntityLinkArray([undefined, { [EntityLinkKey]: 'User:1' }])).toBe(true);
  });

  it('should return true for mixed array when first non-null item is entity link', () => {
    expect(isEntityLinkArray([{ [EntityLinkKey]: 'User:1' }, 'string', 42])).toBe(true);
  });
});

describe('isEntityLinkArrayEqual', () => {
  it('should return true for same keys in same order', () => {
    expect(
      isEntityLinkArrayEqual(
        [{ [EntityLinkKey]: 'User:1' }, { [EntityLinkKey]: 'User:2' }],
        [{ [EntityLinkKey]: 'User:1' }, { [EntityLinkKey]: 'User:2' }],
      ),
    ).toBe(true);
  });

  it('should return false for different keys', () => {
    expect(isEntityLinkArrayEqual([{ [EntityLinkKey]: 'User:1' }], [{ [EntityLinkKey]: 'User:2' }])).toBe(false);
  });

  it('should return false for different lengths', () => {
    expect(
      isEntityLinkArrayEqual(
        [{ [EntityLinkKey]: 'User:1' }],
        [{ [EntityLinkKey]: 'User:1' }, { [EntityLinkKey]: 'User:2' }],
      ),
    ).toBe(false);
  });

  it('should return true for both empty', () => {
    expect(isEntityLinkArrayEqual([], [])).toBe(true);
  });

  it('should return true for same null slots', () => {
    expect(isEntityLinkArrayEqual([null, { [EntityLinkKey]: 'User:1' }], [null, { [EntityLinkKey]: 'User:1' }])).toBe(
      true,
    );
  });

  it('should return false for null vs non-null', () => {
    expect(isEntityLinkArrayEqual([null], [{ [EntityLinkKey]: 'User:1' }])).toBe(false);
  });

  it('should return false for different order', () => {
    expect(
      isEntityLinkArrayEqual(
        [{ [EntityLinkKey]: 'User:1' }, { [EntityLinkKey]: 'User:2' }],
        [{ [EntityLinkKey]: 'User:2' }, { [EntityLinkKey]: 'User:1' }],
      ),
    ).toBe(false);
  });

  it('should return false for one empty one not', () => {
    expect(isEntityLinkArrayEqual([], [{ [EntityLinkKey]: 'User:1' }])).toBe(false);
  });
});

describe('mergeFields', () => {
  it('should not modify the values it merges', () => {
    const existing = { color: 'red', accent: { size: 1 } };
    const incoming = { accent: { size: 2 } };
    const target = { theme: existing };

    mergeFields(target, { theme: incoming }, true);

    expect(target).toEqual({ theme: { color: 'red', accent: { size: 2 } } });
    expect(existing).toEqual({ color: 'red', accent: { size: 1 } });
    expect(incoming).toEqual({ accent: { size: 2 } });
  });

  it('should keep a normalized object normalized when unmarked data is merged into it', () => {
    const existing = { color: 'red' };
    markNormalized(existing);
    const target = { theme: existing };

    mergeFields(target, { theme: { size: 1 } }, true);

    // Only a normalized object is merged into another one, others replace it.
    const other = { theme: { shade: 'dark' } };
    mergeFields(other, target);
    expect(other).toEqual({ theme: { shade: 'dark', color: 'red', size: 1 } });
  });
});
