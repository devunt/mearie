import { describe, it, expect, vi } from 'vitest';
import { Cache } from './cache.ts';
import type { Artifact, FieldSelection, FragmentRefs, SchemaMeta, Selection } from '@mearie/shared';
import { FragmentRefKey, FragmentVarsKey } from './constants.ts';
import type { CacheNotification, Patch } from './types.ts';
import { applyPatchesImmutable, applyPatchesMutable } from './patch.ts';
import { isEqual } from './utils.ts';

const schema: SchemaMeta = {
  entities: {
    User: { keyFields: ['id'] },
    Post: { keyFields: ['id'] },
    Comment: { keyFields: ['postId', 'id'] },
    Profile: { keyFields: ['_id'] },
  },
  inputs: {},
  scalars: {},
};

const createArtifact = <K extends 'query' | 'mutation' | 'fragment'>(
  kind: K,
  name: string,
  selections: Artifact['selections'],
): Artifact<K> => ({
  kind,
  name,
  body: '',
  selections,
});

describe('Cache', () => {
  describe('constructor', () => {
    it('should create cache instance with schema metadata', () => {
      const cache = new Cache(schema);
      expect(cache).toBeInstanceOf(Cache);
    });
  });

  describe('readQuery', () => {
    it('should return null when query not in cache', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      const result = cache.readQuery(artifact, {});
      expect(result.data).toBeNull();
    });

    it('should read scalar field from cache', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      const result = cache.readQuery(artifact, {}).data;
      expect(result).toEqual({ name: 'Alice' });
    });

    it('should denormalize entity from cache', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(cache.readQuery(artifact, {}).data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });
    });

    it('should denormalize array of entities', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );
      expect(cache.readQuery(artifact, {}).data).toEqual({
        users: [
          { __typename: 'User', id: '1', name: 'Alice' },
          { __typename: 'User', id: '2', name: 'Bob' },
        ],
      });
    });

    it('should return null for partial data', () => {
      const cache = new Cache(schema);
      const artifact1 = createArtifact('query', 'GetUserName', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const artifact2 = createArtifact('query', 'GetUserEmail', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact1, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(cache.readQuery(artifact2, {}).data).toBeNull();
    });

    it('should detect stale data', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.invalidate({ __typename: 'User', id: '1' });
      const result = cache.readQuery(artifact, {});
      expect(result.stale).toBe(true);
      expect(result.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });
    });

    it('should return stale: false for empty cache', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      const result = cache.readQuery(artifact, {});
      expect(result.data).toBeNull();
      expect(result.stale).toBe(false);
    });

    it('should handle field arguments', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetPosts', [
        {
          kind: 'Field',
          name: 'posts',
          type: 'Post',
          args: { limit: { kind: 'literal', value: 10 } },
        },
      ]);
      cache.writeQuery(artifact, {}, { posts: ['post1', 'post2'] });
      expect(cache.readQuery(artifact, {}).data).toEqual({ posts: ['post1', 'post2'] });
    });

    it('should handle variable arguments', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetPosts', [
        {
          kind: 'Field',
          name: 'posts',
          type: 'Post',
          args: { limit: { kind: 'variable', name: 'limit' } },
        },
      ]);
      cache.writeQuery(artifact, { limit: 5 }, { posts: ['post1', 'post2'] });
      expect(cache.readQuery(artifact, { limit: 5 }).data).toEqual({ posts: ['post1', 'post2'] });
    });

    it('should read null value', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: null });
      expect(cache.readQuery(artifact, {}).data).toEqual({ name: null });
    });
  });

  describe('writeQuery', () => {
    it('should write scalar field and read it back', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      expect(cache.readQuery(artifact, {}).data).toEqual({ name: 'Alice' });
    });

    it('should write multiple scalar fields to cache', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        { kind: 'Field', name: 'name', type: 'String' },
        { kind: 'Field', name: 'age', type: 'Int' },
      ]);
      cache.writeQuery(artifact, {}, { name: 'Alice', age: 30 });
      expect(cache.readQuery(artifact, {}).data).toEqual({ name: 'Alice', age: 30 });
    });

    it('should write entity and normalize', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(cache.readQuery(artifact, {}).data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });
    });

    it('should update existing entity', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });
      expect(cache.readQuery(artifact, {}).data).toEqual({ user: { __typename: 'User', id: '1', name: 'Bob' } });
    });

    it('should write array of entities', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );
      expect(cache.readQuery(artifact, {}).data).toEqual({
        users: [
          { __typename: 'User', id: '1', name: 'Alice' },
          { __typename: 'User', id: '2', name: 'Bob' },
        ],
      });
    });

    it('should handle field arguments', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetPosts', [
        {
          kind: 'Field',
          name: 'posts',
          type: 'Post',
          args: { limit: { kind: 'literal', value: 10 } },
        },
      ]);
      cache.writeQuery(artifact, {}, { posts: ['post1', 'post2'] });
      expect(cache.readQuery(artifact, {}).data).toEqual({ posts: ['post1', 'post2'] });
    });

    it('should write null value', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: null });
      expect(cache.readQuery(artifact, {}).data).toEqual({ name: null });
    });

    it('should not call listener when same value is rewritten', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(listener).not.toHaveBeenCalled();
    });

    it('should write nested entity and scalar', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetPost', [
        {
          kind: 'Field',
          name: 'post',
          type: 'Post',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'author',
              type: 'User',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'name', type: 'String' },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          post: {
            __typename: 'Post',
            id: '1',
            author: { __typename: 'User', id: '1', name: 'Alice' },
          },
        },
      );
      expect(cache.readQuery(artifact, {}).data).toEqual({
        post: {
          __typename: 'Post',
          id: '1',
          author: { __typename: 'User', id: '1', name: 'Alice' },
        },
      });
    });

    it('should merge fields into existing entity', () => {
      const cache = new Cache(schema);
      const artifact1 = createArtifact('query', 'GetUserName', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const artifact2 = createArtifact('query', 'GetUserEmail', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact1, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeQuery(artifact2, {}, { user: { __typename: 'User', id: '1', email: 'alice@example.com' } });
      expect(cache.readQuery(artifact2, {}).data).toEqual({
        user: { __typename: 'User', id: '1', email: 'alice@example.com' },
      });
    });

    it('should trigger subscriptions when writing to cache', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should trigger multiple subscriptions when writing to cache', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      const listener1 = vi.fn();
      const listener2 = vi.fn();
      cache.subscribeQuery(artifact, {}, listener1);
      cache.subscribeQuery(artifact, {}, listener2);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);
    });

    it('should trigger entity field subscriptions when normalizing entity', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should trigger subscriptions when entity array order changes', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );
      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);
      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '2', name: 'Bob' },
            { __typename: 'User', id: '1', name: 'Alice' },
          ],
        },
      );
      expect(listener).toHaveBeenCalledTimes(1);
      expect(cache.readQuery(artifact, {}).data).toEqual({
        users: [
          { __typename: 'User', id: '2', name: 'Bob' },
          { __typename: 'User', id: '1', name: 'Alice' },
        ],
      });
    });
  });

  describe('subscribeQuery initial', () => {
    it('should return correct data on cache hit', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      const result = cache.subscribeQuery(artifact, {}, vi.fn());
      expect(result.data).toEqual({ name: 'Alice' });
      expect(result.stale).toBe(false);
      result.unsubscribe();
    });

    it('should return stale: true when data is stale', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.invalidate({ __typename: 'User', id: '1' });
      const result = cache.subscribeQuery(artifact, {}, vi.fn());
      expect(result.stale).toBe(true);
      expect(result.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });
      result.unsubscribe();
    });

    it('should return data: null on cache miss', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      const result = cache.subscribeQuery(artifact, {}, vi.fn());
      expect(result.data).toBeNull();
      result.unsubscribe();
    });

    it('should return unsubscribe function and subId', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      const result = cache.subscribeQuery(artifact, {}, vi.fn());
      expect(typeof result.unsubscribe).toBe('function');
      expect(typeof result.subId).toBe('number');
      result.unsubscribe();
    });
  });

  describe('subscribeQuery patches', () => {
    it('should emit set patch for scalar change', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { name: 'Bob' });

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches).toEqual([{ type: 'set', path: ['name'], value: 'Bob' }]);

      unsubscribe();
    });

    it('should emit multiple set patches for multiple scalar changes', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        { kind: 'Field', name: 'name', type: 'String' },
        { kind: 'Field', name: 'age', type: 'Int' },
      ]);
      cache.writeQuery(artifact, {}, { name: 'Alice', age: 30 });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { name: 'Bob', age: 25 });

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches.length).toBe(2);
      expect(patches).toContainEqual({ type: 'set', path: ['name'], value: 'Bob' });
      expect(patches).toContainEqual({ type: 'set', path: ['age'], value: 25 });

      unsubscribe();
    });

    it('should emit patches for entity scalar field change', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches).toContainEqual({ type: 'set', path: ['user', 'name'], value: 'Bob' });

      unsubscribe();
    });

    it('should emit set null when entity ref becomes null', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { user: null });

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches).toContainEqual({ type: 'set', path: ['user'], value: null });

      unsubscribe();
    });

    it('should emit set denormalized when null becomes entity ref', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: null });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches.length).toBeGreaterThan(0);
      const setPatch = patches.find(
        (p): p is Extract<Patch, { type: 'set' }> =>
          p.type === 'set' && JSON.stringify(p.path) === JSON.stringify(['user']),
      );
      expect(setPatch).toBeDefined();
      expect(setPatch!.value).toEqual({ __typename: 'User', id: '1', name: 'Alice' });

      unsubscribe();
    });

    it('should emit splice patch for list add', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          users: [{ __typename: 'User', id: '1', name: 'Alice' }],
        },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches).toContainEqual({
        type: 'splice',
        path: ['users'],
        index: 1,
        deleteCount: 0,
        items: [{ __typename: 'User', id: '2', name: 'Bob' }],
      });

      unsubscribe();
    });

    it('should emit splice patch for list delete', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(
        artifact,
        {},
        {
          users: [{ __typename: 'User', id: '1', name: 'Alice' }],
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches).toContainEqual({
        type: 'splice',
        path: ['users'],
        index: 1,
        deleteCount: 1,
        items: [],
      });

      unsubscribe();
    });

    it('should emit swap patch for list reorder', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '2', name: 'Bob' },
            { __typename: 'User', id: '1', name: 'Alice' },
          ],
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches).toContainEqual({
        type: 'swap',
        path: ['users'],
        i: 0,
        j: 1,
      });

      unsubscribe();
    });

    it('should produce correct patches after consecutive array reorders', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);

      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
            { __typename: 'User', id: '3', name: 'Charlie' },
          ],
        },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '3', name: 'Charlie' },
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const { data: data1 } = cache.readQuery(artifact, {});
      expect(data1).toEqual({
        users: [
          { __typename: 'User', id: '3', name: 'Charlie' },
          { __typename: 'User', id: '1', name: 'Alice' },
          { __typename: 'User', id: '2', name: 'Bob' },
        ],
      });

      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '2', name: 'Bob' },
            { __typename: 'User', id: '3', name: 'Charlie' },
            { __typename: 'User', id: '1', name: 'Alice' },
          ],
        },
      );

      expect(listener).toHaveBeenCalledTimes(2);
      const { data: data2 } = cache.readQuery(artifact, {});
      expect(data2).toEqual({
        users: [
          { __typename: 'User', id: '2', name: 'Bob' },
          { __typename: 'User', id: '3', name: 'Charlie' },
          { __typename: 'User', id: '1', name: 'Alice' },
        ],
      });

      unsubscribe();
    });

    it('should not call listener when data is unchanged', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      expect(listener).not.toHaveBeenCalled();

      unsubscribe();
    });

    it('should call listener(null) when stale is cleared but data is unchanged', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.invalidate({ __typename: 'User', id: '1' });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({ type: 'stale' });
      listener.mockClear();

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({ type: 'stale' });

      unsubscribe();
    });

    it('should emit patches when entity fields change via another query', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const updateArtifact = createArtifact('mutation', 'UpdateUser', [
        {
          kind: 'Field',
          name: 'updateUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(updateArtifact, {}, { updateUser: { __typename: 'User', id: '1', name: 'Bob' } });

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches).toContainEqual({ type: 'set', path: ['user', 'name'], value: 'Bob' });

      unsubscribe();
    });

    it('should call listener only once per write even with multiple fields', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        { kind: 'Field', name: 'name', type: 'String' },
        { kind: 'Field', name: 'age', type: 'Int' },
      ]);
      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);
      cache.writeQuery(artifact, {}, { name: 'Alice', age: 30 });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should not call listener when different field is updated', () => {
      const cache = new Cache(schema);
      const artifact1 = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      const artifact2 = createArtifact('query', 'GetAge', [{ kind: 'Field', name: 'age', type: 'Int' }]);
      const listener = vi.fn();
      cache.subscribeQuery(artifact1, {}, listener);
      cache.writeQuery(artifact2, {}, { age: 30 });
      expect(listener).not.toHaveBeenCalled();
    });

    it('should handle multiple subscriptions to same query', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      const listener1 = vi.fn();
      const listener2 = vi.fn();
      cache.subscribeQuery(artifact, {}, listener1);
      cache.subscribeQuery(artifact, {}, listener2);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);
    });

    it('should cleanup subscription when unsubscribed', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      const listener1 = vi.fn();
      const listener2 = vi.fn();
      const { unsubscribe: unsub1 } = cache.subscribeQuery(artifact, {}, listener1);
      cache.subscribeQuery(artifact, {}, listener2);
      unsub1();
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      expect(listener1).not.toHaveBeenCalled();
      expect(listener2).toHaveBeenCalledTimes(1);
    });

    it('should notify when fragment field changes and query explicitly requests overlapping field', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
        { kind: 'Field' as const, name: 'email', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections },
          ],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' },
        },
      );
      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(queryArtifact, {}, listener);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          user: { __typename: 'User', id: '1', name: 'Bob', email: 'alice@example.com' },
        },
      );
      expect(listener).toHaveBeenCalledTimes(1);
      unsubscribe();
    });
  });

  describe('subscribeQuery unsubscribe', () => {
    it('should not call listener after unsubscribe', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      unsubscribe();

      cache.writeQuery(artifact, {}, { name: 'Bob' });

      expect(listener).not.toHaveBeenCalled();
    });

    it('should still notify other subscribers after partial unsubscribe', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });

      const listener1 = vi.fn();
      const listener2 = vi.fn();

      const sub1 = cache.subscribeQuery(artifact, {}, listener1);
      const sub2 = cache.subscribeQuery(artifact, {}, listener2);

      sub1.unsubscribe();

      cache.writeQuery(artifact, {}, { name: 'Bob' });

      expect(listener1).not.toHaveBeenCalled();
      expect(listener2).toHaveBeenCalledTimes(1);

      sub2.unsubscribe();
    });
  });

  describe('subscribeQuery multiple', () => {
    it('should emit independent patches to same query subscribers', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });

      const listener1 = vi.fn();
      const listener2 = vi.fn();

      const sub1 = cache.subscribeQuery(artifact, {}, listener1);
      const sub2 = cache.subscribeQuery(artifact, {}, listener2);

      cache.writeQuery(artifact, {}, { name: 'Bob' });

      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);

      sub1.unsubscribe();
      sub2.unsubscribe();
    });

    it('should only emit patches to relevant query subscribers', () => {
      const cache = new Cache(schema);
      const artifact1 = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      const artifact2 = createArtifact('query', 'GetAge', [{ kind: 'Field', name: 'age', type: 'Int' }]);

      cache.writeQuery(artifact1, {}, { name: 'Alice' });
      cache.writeQuery(artifact2, {}, { age: 30 });

      const listener1 = vi.fn();
      const listener2 = vi.fn();

      const sub1 = cache.subscribeQuery(artifact1, {}, listener1);
      const sub2 = cache.subscribeQuery(artifact2, {}, listener2);

      cache.writeQuery(artifact2, {}, { age: 25 });

      expect(listener1).not.toHaveBeenCalled();
      expect(listener2).toHaveBeenCalledTimes(1);

      sub1.unsubscribe();
      sub2.unsubscribe();
    });

    it('should handle same entity referenced in multiple queries independently', () => {
      const cache = new Cache(schema);
      const artifact1 = createArtifact('query', 'GetUser1', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const artifact2 = createArtifact('query', 'GetUser2', [
        {
          kind: 'Field',
          name: 'currentUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);

      cache.writeQuery(artifact1, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeQuery(artifact2, {}, { currentUser: { __typename: 'User', id: '1', email: 'alice@example.com' } });

      const listener1 = vi.fn();
      const listener2 = vi.fn();
      const sub1 = cache.subscribeQuery(artifact1, {}, listener1);
      const sub2 = cache.subscribeQuery(artifact2, {}, listener2);

      cache.writeQuery(artifact1, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });

      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).not.toHaveBeenCalled();

      sub1.unsubscribe();
      sub2.unsubscribe();
    });
  });

  describe('subscribeFragment', () => {
    it('should emit patches for field change', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const queryResult = cache.readQuery(queryArtifact, {}).data as { user: FragmentRefs<string> };
      const fragmentRef = queryResult.user;
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeFragment(fragmentArtifact, fragmentRef, listener);

      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches).toContainEqual({ type: 'set', path: ['name'], value: 'Bob' });

      unsubscribe();
    });

    it('should not call listener for different entity', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact1 = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      const queryArtifact2 = createArtifact('query', 'GetOtherUser', [
        {
          kind: 'Field',
          name: 'otherUser',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);

      cache.writeQuery(queryArtifact1, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeQuery(queryArtifact2, {}, { otherUser: { __typename: 'User', id: '2', name: 'Bob' } });

      const queryResult = cache.readQuery(queryArtifact1, {}).data as { user: FragmentRefs<string> };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeFragment(fragmentArtifact, queryResult.user, listener);

      cache.writeQuery(queryArtifact2, {}, { otherUser: { __typename: 'User', id: '2', name: 'Charlie' } });

      expect(listener).not.toHaveBeenCalled();

      unsubscribe();
    });

    it('should not call listener after unsubscribe', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const queryResult = cache.readQuery(queryArtifact, {}).data as { user: FragmentRefs<string> };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeFragment(fragmentArtifact, queryResult.user, listener);

      unsubscribe();

      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });

      expect(listener).not.toHaveBeenCalled();
    });

    it('should emit all data once the missing fields of a partial fragment are written', () => {
      const cache = new Cache(schema);

      const basicQueryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(basicQueryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
        { kind: 'Field' as const, name: 'email', type: 'String' },
      ];
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const fragmentRef = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;

      const listener = vi.fn();
      const { data, unsubscribe } = cache.subscribeFragment(fragmentArtifact, fragmentRef, listener);

      expect(data).toBeNull();

      const fullQueryArtifact = createArtifact('query', 'GetUserFull', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        fullQueryArtifact,
        {},
        {
          user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' },
        },
      );

      const value = { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' };
      expect(listener.mock.calls).toEqual([[{ type: 'patch', patches: [{ type: 'set', path: [], value }] }]]);

      unsubscribe();
    });

    it('should handle entity not in cache', () => {
      const cache = new Cache(schema);
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', [
        { kind: 'Field', name: '__typename', type: 'String' },
        { kind: 'Field', name: 'id', type: 'ID' },
        { kind: 'Field', name: 'name', type: 'String' },
      ]);
      const fragmentRef = { [FragmentRefKey]: 'User:999' } as unknown as FragmentRefs<string>;

      const result = cache.subscribeFragment(fragmentArtifact, fragmentRef, vi.fn());
      expect(result.data).toBeNull();
      expect(result.stale).toBe(false);
    });

    it('should handle multiple subscriptions to same fragment', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const queryResult = cache.readQuery(queryArtifact, {}).data as { user: FragmentRefs<string> };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);

      const listener1 = vi.fn();
      const listener2 = vi.fn();
      const { unsubscribe: unsub1 } = cache.subscribeFragment(fragmentArtifact, queryResult.user, listener1);
      const { unsubscribe: unsub2 } = cache.subscribeFragment(fragmentArtifact, queryResult.user, listener2);

      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });

      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);

      unsub1();
      unsub2();
    });

    it('should resolve variable-dependent fields in entity fragment without fragment arguments', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        {
          kind: 'Field' as const,
          name: 'posts',
          type: 'PostConnection',
          args: { count: { kind: 'variable' as const, name: 'count' } },
        },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserPosts', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        { count: 5 },
        { user: { __typename: 'User', id: '1', posts: ['post1', 'post2'] } },
      );

      const queryResult = cache.readQuery(queryArtifact, { count: 5 }).data as { user: FragmentRefs<string> };
      const fragmentArtifact = createArtifact('fragment', 'UserPosts', fragmentSelections);

      const listener = vi.fn();
      const { data, unsubscribe } = cache.subscribeFragment(fragmentArtifact, queryResult.user, listener);

      expect(data).not.toBeNull();
      expect((data as Record<string, unknown>).posts).toEqual(['post1', 'post2']);

      unsubscribe();
    });

    it('should resolve variable-dependent fields in root fragment without fragment arguments', () => {
      const entitySchema: SchemaMeta = { entities: { Entity: { keyFields: ['id'] } }, inputs: {}, scalars: {} };
      const cache = new Cache(entitySchema);
      const fragmentSelections = [
        {
          kind: 'Field' as const,
          name: 'entity',
          type: 'Entity',
          args: { slug: { kind: 'variable' as const, name: 'slug' } },
          selections: [
            { kind: 'Field' as const, name: '__typename', type: 'String' },
            { kind: 'Field' as const, name: 'id', type: 'ID' },
            { kind: 'Field' as const, name: 'title', type: 'String' },
          ],
        },
      ];
      const queryArtifact = createArtifact('query', 'GetPage', [
        { kind: 'FragmentSpread', name: 'PageFragment', selections: fragmentSelections },
      ]);
      cache.writeQuery(
        queryArtifact,
        { slug: 'hello' },
        { entity: { __typename: 'Entity', id: '1', title: 'Hello World' } },
      );

      const queryResult = cache.readQuery(queryArtifact, { slug: 'hello' }).data as FragmentRefs<string>;
      const fragmentArtifact = createArtifact('fragment', 'PageFragment', fragmentSelections);

      const listener = vi.fn();
      const { data, unsubscribe } = cache.subscribeFragment(fragmentArtifact, queryResult, listener);

      expect(data).not.toBeNull();
      expect((data as Record<string, unknown>).entity).toEqual({
        __typename: 'Entity',
        id: '1',
        title: 'Hello World',
      });

      unsubscribe();
    });
  });

  describe('readFragment', () => {
    it('should return null for invalid fragment reference', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('fragment', 'UserFragment', [
        { kind: 'Field', name: '__typename', type: 'String' },
        { kind: 'Field', name: 'id', type: 'ID' },
        { kind: 'Field', name: 'name', type: 'String' },
      ]);
      expect(cache.readFragment(artifact, {} as FragmentRefs<string>).data).toBeNull();
    });

    it('should return null when entity not in cache', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('fragment', 'UserFragment', [
        { kind: 'Field', name: '__typename', type: 'String' },
        { kind: 'Field', name: 'id', type: 'ID' },
        { kind: 'Field', name: 'name', type: 'String' },
      ]);
      const fragmentRef = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
      expect(cache.readFragment(artifact, fragmentRef).data).toBeNull();
    });

    it('should read fragment from cache', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
        { kind: 'Field' as const, name: 'email', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );

      const queryResult = cache.readQuery(queryArtifact, {}).data as { user: FragmentRefs<string> };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', [
        { kind: 'Field', name: '__typename', type: 'String' },
        { kind: 'Field', name: 'id', type: 'ID' },
        { kind: 'Field', name: 'name', type: 'String' },
      ]);
      expect(cache.readFragment(fragmentArtifact, queryResult.user).data).toEqual({
        __typename: 'User',
        id: '1',
        name: 'Alice',
      });
    });

    it('should return null when fragment data is partial', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const queryResult = cache.readQuery(queryArtifact, {}).data as { user: FragmentRefs<string> };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', [
        { kind: 'Field', name: '__typename', type: 'String' },
        { kind: 'Field', name: 'id', type: 'ID' },
        { kind: 'Field', name: 'email', type: 'String' },
      ]);
      expect(cache.readFragment(fragmentArtifact, queryResult.user).data).toBeNull();
    });
  });

  describe('readFragments', () => {
    it('should return empty array for empty fragmentRefs', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('fragment', 'UserFragment', [
        { kind: 'Field', name: '__typename', type: 'String' },
        { kind: 'Field', name: 'id', type: 'ID' },
        { kind: 'Field', name: 'name', type: 'String' },
      ]);
      expect(cache.readFragments(artifact, []).data).toEqual([]);
    });

    it('should read all fragments from cache', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );

      const queryResult = cache.readQuery(queryArtifact, {}).data as { users: FragmentRefs<string>[] };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      expect(cache.readFragments(fragmentArtifact, queryResult.users).data).toEqual([
        { __typename: 'User', id: '1', name: 'Alice' },
        { __typename: 'User', id: '2', name: 'Bob' },
      ]);
    });

    it('should return null if any fragment ref is missing', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const validRef = (cache.readQuery(queryArtifact, {}).data as { user: FragmentRefs<string> }).user;
      const missingRef = { [FragmentRefKey]: 'User:999' } as unknown as FragmentRefs<string>;
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      expect(cache.readFragments(fragmentArtifact, [validRef, missingRef]).data).toBeNull();
    });

    it('should return null if any fragment data is partial', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );

      const queryResult = cache.readQuery(queryArtifact, {}).data as { users: FragmentRefs<string>[] };
      const fragmentRefs = queryResult.users;

      const fragmentArtifact = createArtifact('fragment', 'UserFragment', [
        { kind: 'Field', name: '__typename', type: 'String' },
        { kind: 'Field', name: 'id', type: 'ID' },
        { kind: 'Field', name: 'email', type: 'String' },
      ]);
      const result = cache.readFragments(fragmentArtifact, fragmentRefs).data;
      expect(result).toBeNull();
    });
  });

  describe('subscribeFragments', () => {
    it('should return unsubscribe function', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );
      const queryResult = cache.readQuery(queryArtifact, {}).data as { users: FragmentRefs<string>[] };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const unsubscribe = cache.subscribeFragments(fragmentArtifact, queryResult.users, vi.fn());
      expect(typeof unsubscribe).toBe('function');
      unsubscribe();
    });

    it('should call listener when any fragment field is updated', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );
      const queryResult = cache.readQuery(queryArtifact, {}).data as { users: FragmentRefs<string>[] };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);

      const listener = vi.fn();
      const unsubscribe = cache.subscribeFragments(fragmentArtifact, queryResult.users, listener);

      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice Updated' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );

      expect(listener).toHaveBeenCalled();
      unsubscribe();
    });

    it('should call listener when second fragment field is updated', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );
      const queryResult = cache.readQuery(queryArtifact, {}).data as { users: FragmentRefs<string>[] };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);

      const listener = vi.fn();
      const unsubscribe = cache.subscribeFragments(fragmentArtifact, queryResult.users, listener);

      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob Updated' },
          ],
        },
      );

      expect(listener).toHaveBeenCalled();
      unsubscribe();
    });

    it('should not call listener after unsubscribe', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );
      const queryResult = cache.readQuery(queryArtifact, {}).data as { users: FragmentRefs<string>[] };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);

      const listener = vi.fn();
      const unsubscribe = cache.subscribeFragments(fragmentArtifact, queryResult.users, listener);
      unsubscribe();

      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice Updated' },
            { __typename: 'User', id: '2', name: 'Bob Updated' },
          ],
        },
      );
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('invalidate', () => {
    it('should invalidate entity and call listener(null)', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.invalidate({ __typename: 'User', id: '1' });

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({ type: 'stale' });

      unsubscribe();
    });

    it('should invalidate entity field and call listener(null)', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.invalidate({ __typename: 'User', id: '1', $field: 'email' });

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({ type: 'stale' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);

      unsubscribe();
    });

    it('should invalidate all entities by typename', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );
      cache.invalidate({ __typename: 'User' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
    });

    it('should invalidate root query', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      cache.invalidate({ __typename: 'Query' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
    });

    it('should invalidate specific root query field', () => {
      const cache = new Cache(schema);
      const artifact1 = createArtifact('query', 'GetPosts', [
        {
          kind: 'Field',
          name: 'posts',
          type: 'Post',
          args: { limit: { kind: 'literal', value: 10 } },
        },
      ]);
      const artifact2 = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact1, {}, { posts: ['post1', 'post2'] });
      cache.writeQuery(artifact2, {}, { name: 'Alice' });

      cache.invalidate({ __typename: 'Query', $field: 'posts', $args: { limit: 10 } });

      expect(cache.readQuery(artifact1, {}).stale).toBe(true);
      expect(cache.readQuery(artifact2, {}).stale).toBe(false);
    });

    it('should not throw when invalidating nonexistent entity', () => {
      const cache = new Cache(schema);
      expect(() => cache.invalidate({ __typename: 'User', id: '999' })).not.toThrow();
      expect(() => cache.invalidate({ __typename: 'NonExistent' })).not.toThrow();
    });

    it('should handle entity with composite key', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetComment', [
        {
          kind: 'Field',
          name: 'comment',
          type: 'Comment',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'postId', type: 'ID' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'text', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { comment: { __typename: 'Comment', postId: '1', id: '1', text: 'Great!' } });
      cache.invalidate({ __typename: 'Comment', postId: '1', id: '1' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
    });

    it('should handle multiple targets', () => {
      const cache = new Cache(schema);
      const userArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const nameArtifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(userArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeQuery(nameArtifact, {}, { name: 'Root' });

      cache.invalidate({ __typename: 'User', id: '1' }, { __typename: 'Query', $field: 'name' });

      expect(cache.readQuery(userArtifact, {}).stale).toBe(true);
      expect(cache.readQuery(nameArtifact, {}).stale).toBe(true);
    });

    it('should handle entity with _id key field', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetProfile', [
        {
          kind: 'Field',
          name: 'profile',
          type: 'Profile',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: '_id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { profile: { __typename: 'Profile', _id: 'p1', name: 'Alice' } });
      cache.invalidate({ __typename: 'Profile', _id: 'p1' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
    });

    it('should invalidate typename-wide and affect all entities of that type', () => {
      const cache = new Cache(schema);
      const artifact1 = createArtifact('query', 'GetUser1', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const artifact2 = createArtifact('query', 'GetUser2', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          args: { id: { kind: 'literal', value: '2' } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact1, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeQuery(artifact2, {}, { user: { __typename: 'User', id: '2', name: 'Bob' } });

      cache.invalidate({ __typename: 'User' });

      expect(cache.readQuery(artifact1, {}).stale).toBe(true);
      expect(cache.readQuery(artifact2, {}).stale).toBe(true);
    });

    it('should notify subscribeFragments on entity invalidation', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );

      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const refs = [
        { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>,
        { [FragmentRefKey]: 'User:2' } as unknown as FragmentRefs<string>,
      ];
      const listener = vi.fn();
      const unsubscribe = cache.subscribeFragments(fragmentArtifact, refs, listener);

      cache.invalidate({ __typename: 'User', id: '1' });
      expect(listener).toHaveBeenCalledTimes(1);

      unsubscribe();
    });

    it('should invalidate field across all entities of typename', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' },
            { __typename: 'User', id: '2', name: 'Bob', email: 'bob@example.com' },
          ],
        },
      );
      cache.invalidate({ __typename: 'User', $field: 'email' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
    });

    it('should invalidate specific field on entity with non-id key field', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetProfile', [
        {
          kind: 'Field',
          name: 'profile',
          type: 'Profile',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: '_id', type: 'ID' },
            { kind: 'Field', name: 'bio', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { profile: { __typename: 'Profile', _id: 'p1', bio: 'Hello' } });
      cache.invalidate({ __typename: 'Profile', _id: 'p1', $field: 'bio' });
      const result = cache.readQuery(artifact, {});
      expect(result.data).toEqual({ profile: { __typename: 'Profile', _id: 'p1', bio: 'Hello' } });
      expect(result.stale).toBe(true);
    });

    it('should invalidate composite key entity with $field', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetComment', [
        {
          kind: 'Field',
          name: 'comment',
          type: 'Comment',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'postId', type: 'ID' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'text', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { comment: { __typename: 'Comment', postId: '1', id: '1', text: 'Great!' } });
      cache.invalidate({ __typename: 'Comment', postId: '1', id: '1', $field: 'text' });
      const result = cache.readQuery(artifact, {});
      expect(result.data).toEqual({ comment: { __typename: 'Comment', postId: '1', id: '1', text: 'Great!' } });
      expect(result.stale).toBe(true);
    });

    it('should invalidate root query with $field and $args', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          args: { limit: { kind: 'literal', value: 5 }, offset: { kind: 'literal', value: 0 } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { users: [{ __typename: 'User', id: '1', name: 'Alice' }] });
      cache.invalidate({ __typename: 'Query', $field: 'users', $args: { limit: 5, offset: 0 } });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
    });

    it('should fall back to typename-wide invalidation when key fields are missing', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetProfiles', [
        {
          kind: 'Field',
          name: 'profiles',
          type: 'Profile',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: '_id', type: 'ID' },
            { kind: 'Field', name: 'bio', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          profiles: [
            { __typename: 'Profile', _id: 'p1', bio: 'Hello' },
            { __typename: 'Profile', _id: 'p2', bio: 'World' },
          ],
        },
      );
      cache.invalidate({ __typename: 'Profile' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
    });

    it('should invalidate root query field with all args when $args is omitted', () => {
      const cache = new Cache(schema);
      const artifact1 = createArtifact('query', 'GetPosts1', [
        {
          kind: 'Field',
          name: 'posts',
          type: 'Post',
          array: true,
          args: { limit: { kind: 'literal', value: 20 } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
          ],
        },
      ]);
      const artifact2 = createArtifact('query', 'GetPosts2', [
        {
          kind: 'Field',
          name: 'posts',
          type: 'Post',
          array: true,
          args: { limit: { kind: 'literal', value: 50 } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
          ],
        },
      ]);
      const unrelatedArtifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);

      cache.writeQuery(artifact1, {}, { posts: [{ __typename: 'Post', id: '1' }] });
      cache.writeQuery(artifact2, {}, { posts: [{ __typename: 'Post', id: '2' }] });
      cache.writeQuery(unrelatedArtifact, {}, { name: 'Alice' });

      // Invalidate all 'posts' queries regardless of args
      cache.invalidate({ __typename: 'Query', $field: 'posts' });

      expect(cache.readQuery(artifact1, {}).stale).toBe(true);
      expect(cache.readQuery(artifact2, {}).stale).toBe(true);
      expect(cache.readQuery(unrelatedArtifact, {}).stale).toBe(false);
    });

    it('should notify subscribers when invalidating root field without $args', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetPosts', [
        {
          kind: 'Field',
          name: 'posts',
          type: 'Post',
          array: true,
          args: { limit: { kind: 'literal', value: 10 } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { posts: [{ __typename: 'Post', id: '1' }] });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.invalidate({ __typename: 'Query', $field: 'posts' });
      expect(listener).toHaveBeenCalledWith({ type: 'stale' });

      unsubscribe();
    });

    it('should invalidate entity field with all args when $args is omitted', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'posts',
              type: 'Post',
              array: true,
              args: { limit: { kind: 'literal', value: 5 } },
            },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', posts: ['p1', 'p2'] } });

      // Invalidate 'posts' field on User:1 without specifying args
      cache.invalidate({ __typename: 'User', id: '1', $field: 'posts' });

      expect(cache.readQuery(artifact, {}).stale).toBe(true);
    });
  });

  describe('isStale', () => {
    it('should return true when field is stale', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      const { subId, unsubscribe } = cache.subscribeQuery(artifact, {}, vi.fn());

      cache.invalidate({ __typename: 'User', id: '1', $field: 'name' });
      expect(cache.isStale(subId)).toBe(true);

      unsubscribe();
    });

    it('should return true when entity is stale', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      const { subId, unsubscribe } = cache.subscribeQuery(artifact, {}, vi.fn());

      cache.invalidate({ __typename: 'User', id: '1' });
      expect(cache.isStale(subId)).toBe(true);

      unsubscribe();
    });

    it('should return false when no stale', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      const { subId, unsubscribe } = cache.subscribeQuery(artifact, {}, vi.fn());

      expect(cache.isStale(subId)).toBe(false);

      unsubscribe();
    });

    it('should return false after stale is cleared', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      const { subId, unsubscribe } = cache.subscribeQuery(artifact, {}, vi.fn());

      cache.invalidate({ __typename: 'User', id: '1' });
      expect(cache.isStale(subId)).toBe(true);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(cache.isStale(subId)).toBe(false);

      unsubscribe();
    });
  });

  describe('writeOptimistic / removeOptimistic', () => {
    const userQueryArtifact = createArtifact('query', 'GetUser', [
      {
        kind: 'Field',
        name: 'user',
        type: 'User',
        selections: [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'Field', name: 'name', type: 'String' },
        ],
      },
    ]);

    const mutationArtifact = createArtifact('mutation', 'UpdateUser', [
      {
        kind: 'Field',
        name: 'updateUser',
        type: 'User',
        selections: [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'Field', name: 'name', type: 'String' },
        ],
      },
    ]);

    it('should write optimistic data to a separate layer', () => {
      const cache = new Cache(schema);
      cache.writeQuery(userQueryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeOptimistic('op-1', mutationArtifact, {}, { updateUser: { __typename: 'User', id: '1', name: 'Bob' } });
      expect(cache.readQuery(userQueryArtifact, {}).data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Bob' },
      });
    });

    it('should restore base data after removeOptimistic', () => {
      const cache = new Cache(schema);
      cache.writeQuery(userQueryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeOptimistic('op-1', mutationArtifact, {}, { updateUser: { __typename: 'User', id: '1', name: 'Bob' } });
      cache.removeOptimistic('op-1');
      expect(cache.readQuery(userQueryArtifact, {}).data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Alice' },
      });
    });

    it('should emit patches on writeOptimistic', () => {
      const cache = new Cache(schema);
      cache.writeQuery(userQueryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(userQueryArtifact, {}, listener);

      cache.writeOptimistic('op-1', mutationArtifact, {}, { updateUser: { __typename: 'User', id: '1', name: 'Bob' } });

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches.length).toBeGreaterThan(0);

      const result = cache.readQuery(userQueryArtifact, {});
      expect(result.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Bob' } });

      unsubscribe();
    });

    it('should show optimistic value in storage and restore on rollback', () => {
      const cache = new Cache(schema);
      cache.writeQuery(userQueryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeOptimistic('op-1', mutationArtifact, {}, { updateUser: { __typename: 'User', id: '1', name: 'Bob' } });

      const snapshot = cache.extract();
      const snapshotStorage = (snapshot as unknown as { storage: Record<string, Record<string, unknown>> }).storage;
      expect(snapshotStorage['User:1']?.['name@{}']).toBe('Bob');

      cache.removeOptimistic('op-1');
      expect(cache.readQuery(userQueryArtifact, {}).data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Alice' },
      });
    });

    it('should emit restoration patches on removeOptimistic', () => {
      const cache = new Cache(schema);
      cache.writeQuery(userQueryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(userQueryArtifact, {}, listener);

      cache.writeOptimistic('op-1', mutationArtifact, {}, { updateUser: { __typename: 'User', id: '1', name: 'Bob' } });
      listener.mockClear();

      cache.removeOptimistic('op-1');

      expect(listener).toHaveBeenCalledTimes(1);
      const result = cache.readQuery(userQueryArtifact, {});
      expect(result.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });

      unsubscribe();
    });

    it('should merge multiple optimistic layers', () => {
      const cache = new Cache(schema);
      cache.writeQuery(userQueryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      cache.writeOptimistic('op-1', mutationArtifact, {}, { updateUser: { __typename: 'User', id: '1', name: 'Bob' } });
      cache.writeOptimistic(
        'op-2',
        mutationArtifact,
        {},
        { updateUser: { __typename: 'User', id: '1', name: 'Charlie' } },
      );

      expect(cache.readQuery(userQueryArtifact, {}).data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Charlie' },
      });
    });

    it('should keep remaining layers when one is removed', () => {
      const cache = new Cache(schema);
      cache.writeQuery(userQueryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      cache.writeOptimistic('op-1', mutationArtifact, {}, { updateUser: { __typename: 'User', id: '1', name: 'Bob' } });
      cache.writeOptimistic(
        'op-2',
        mutationArtifact,
        {},
        { updateUser: { __typename: 'User', id: '1', name: 'Charlie' } },
      );

      cache.removeOptimistic('op-2');

      expect(cache.readQuery(userQueryArtifact, {}).data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Bob' },
      });
    });

    it('should handle removeOptimistic for non-existent key', () => {
      const cache = new Cache(schema);
      expect(() => cache.removeOptimistic('non-existent')).not.toThrow();
    });
  });

  describe('extract / hydrate', () => {
    it('should extract storage only', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });

      const snapshot = cache.extract();
      const raw = snapshot as unknown as { storage: Record<string, Record<string, unknown>> };
      expect(raw.storage).toBeDefined();
      expect((snapshot as unknown as Record<string, unknown>).memo).toBeUndefined();
    });

    it('should hydrate and read correctly', () => {
      const serverCache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      serverCache.writeQuery(artifact, {}, { name: 'Alice' });
      const snapshot = serverCache.extract();

      const clientCache = new Cache(schema);
      clientCache.hydrate(snapshot);

      const result = clientCache.readQuery(artifact, {});
      expect(result.data).toEqual({ name: 'Alice' });
    });

    it('should handle empty snapshot', () => {
      const cache = new Cache(schema);
      const emptySnapshot = cache.extract();
      const cache2 = new Cache(schema);
      cache2.hydrate(emptySnapshot);
      expect(
        cache2.readQuery(createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]), {})
          .data,
      ).toBeNull();
    });
  });

  describe('clear', () => {
    it('should clear all cache data', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      cache.clear();
      expect(cache.readQuery(artifact, {}).data).toBeNull();
    });

    it('should clear all entity data', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.clear();
      expect(cache.readQuery(artifact, {}).data).toBeNull();
    });

    it('should keep subscriptions and tell them that the data is gone', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);

      cache.writeQuery(artifact, {}, { name: 'Alice' });
      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);
      cache.writeQuery(artifact, {}, { name: 'Bob' });
      expect(listener).toHaveBeenCalledTimes(1);

      cache.clear();
      expect(listener).toHaveBeenLastCalledWith({ type: 'cleared' });

      cache.writeQuery(artifact, {}, { name: 'Charlie' });
      expect(listener).toHaveBeenLastCalledWith({
        type: 'patch',
        patches: [{ type: 'set', path: [], value: { name: 'Charlie' } }],
      });
      expect(listener).toHaveBeenCalledTimes(3);
    });

    it('should tell a subscription that starts while waiting patches are sent', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      const late = vi.fn();
      cache.subscribeQuery(artifact, {}, ({ type }) => {
        if (type === 'patch') cache.clear();
      });
      // Its patch still waits when the first subscription clears the cache.
      cache.subscribeQuery(artifact, {}, ({ type }) => {
        if (type === 'patch') cache.subscribeQuery(artifact, {}, late);
      });

      cache.writeQuery(artifact, {}, { name: 'Bob' });

      expect(late.mock.calls).toEqual([[{ type: 'cleared' }]]);
    });

    it('should clear stale state', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.invalidate({ __typename: 'User', id: '1' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);

      cache.clear();
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(cache.readQuery(artifact, {}).stale).toBe(false);
    });

    it('should allow writing to cache after clear', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      cache.clear();
      cache.writeQuery(artifact, {}, { name: 'Bob' });
      expect(cache.readQuery(artifact, {}).data).toEqual({ name: 'Bob' });
    });
  });

  describe('stale', () => {
    it('should return stale: false for fresh data', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(cache.readQuery(artifact, {}).stale).toBe(false);
    });

    it('should return stale: true after entity invalidation', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.invalidate({ __typename: 'User', id: '1' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
    });

    it('should return stale: true after field invalidation', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );
      cache.invalidate({ __typename: 'User', id: '1', $field: 'email' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
    });

    it('should clear entity-level stale on writeQuery', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.invalidate({ __typename: 'User', id: '1' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(cache.readQuery(artifact, {}).stale).toBe(false);
    });

    it('should clear field-level stale on writeQuery', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );
      cache.invalidate({ __typename: 'User', id: '1', $field: 'email' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );
      expect(cache.readQuery(artifact, {}).stale).toBe(false);
    });

    it('should not leak stale to unrelated query on same entity (field-level)', () => {
      const cache = new Cache(schema);
      const nameArtifact = createArtifact('query', 'GetUserName', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const emailArtifact = createArtifact('query', 'GetUserEmail', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(nameArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeQuery(emailArtifact, {}, { user: { __typename: 'User', id: '1', email: 'alice@example.com' } });

      cache.invalidate({ __typename: 'User', id: '1', $field: 'email' });

      expect(cache.readQuery(nameArtifact, {}).stale).toBe(false);
      expect(cache.readQuery(emailArtifact, {}).stale).toBe(true);
    });

    it('should not clear stale for unwritten fields on partial write', () => {
      const cache = new Cache(schema);
      const fullArtifact = createArtifact('query', 'GetUserFull', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      const nameOnlyArtifact = createArtifact('query', 'GetUserName', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        fullArtifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );
      cache.invalidate({ __typename: 'User', id: '1', $field: 'email' });
      expect(cache.readQuery(fullArtifact, {}).stale).toBe(true);
      cache.writeQuery(nameOnlyArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(cache.readQuery(fullArtifact, {}).stale).toBe(true);
    });

    it('should return stale: true after root query invalidation', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });
      cache.invalidate({ __typename: 'Query' });
      expect(cache.readQuery(artifact, {}).stale).toBe(true);
      expect(cache.readQuery(artifact, {}).data).toEqual({ name: 'Alice' });
    });

    it('should return data: null and stale: false for partial + stale', () => {
      const cache = new Cache(schema);
      const writeArtifact = createArtifact('query', 'GetUserName', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const readArtifact = createArtifact('query', 'GetUserFull', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(writeArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.invalidate({ __typename: 'User', id: '1' });
      const result = cache.readQuery(readArtifact, {});
      expect(result.data).toBeNull();
      expect(result.stale).toBe(false);
    });

    it('should return stale: false for fresh fragment', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const fragmentRef = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const result = cache.readFragment(fragmentArtifact, fragmentRef);
      expect(result.stale).toBe(false);
      expect(result.data).toEqual({ __typename: 'User', id: '1', name: 'Alice' });
    });

    it('should return stale: true after entity invalidation', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.invalidate({ __typename: 'User', id: '1' });

      const fragmentRef = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const result = cache.readFragment(fragmentArtifact, fragmentRef);
      expect(result.stale).toBe(true);
      expect(result.data).toEqual({ __typename: 'User', id: '1', name: 'Alice' });
    });

    it('should return stale: true after field invalidation of included field', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
        { kind: 'Field' as const, name: 'email', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );
      cache.invalidate({ __typename: 'User', id: '1', $field: 'email' });

      const fragmentRef = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const result = cache.readFragment(fragmentArtifact, fragmentRef);
      expect(result.stale).toBe(true);
    });

    it('should return stale: false after field invalidation of non-included field', () => {
      const cache = new Cache(schema);
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );
      cache.invalidate({ __typename: 'User', id: '1', $field: 'email' });

      const fragmentRef = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
      const fragmentArtifact = createArtifact('fragment', 'NameFragment', [
        { kind: 'Field', name: '__typename', type: 'String' },
        { kind: 'Field', name: 'id', type: 'ID' },
        { kind: 'Field', name: 'name', type: 'String' },
      ]);
      const result = cache.readFragment(fragmentArtifact, fragmentRef);
      expect(result.stale).toBe(false);
      expect(result.data).toEqual({ __typename: 'User', id: '1', name: 'Alice' });
    });

    it('should return stale: false when all fragments are fresh', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );

      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const refs = [
        { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>,
        { [FragmentRefKey]: 'User:2' } as unknown as FragmentRefs<string>,
      ];
      const result = cache.readFragments(fragmentArtifact, refs);
      expect(result.stale).toBe(false);
    });

    it('should return stale: true when one fragment is stale', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );
      cache.invalidate({ __typename: 'User', id: '1' });

      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const refs = [
        { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>,
        { [FragmentRefKey]: 'User:2' } as unknown as FragmentRefs<string>,
      ];
      const result = cache.readFragments(fragmentArtifact, refs);
      expect(result.stale).toBe(true);
    });

    it('should return stale: true when all fragments are stale', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );
      cache.invalidate({ __typename: 'User', id: '1' });
      cache.invalidate({ __typename: 'User', id: '2' });

      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const refs = [
        { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>,
        { [FragmentRefKey]: 'User:2' } as unknown as FragmentRefs<string>,
      ];
      const result = cache.readFragments(fragmentArtifact, refs);
      expect(result.stale).toBe(true);
    });

    it('should notify subscriber when only entity-level stale clears (identical data)', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.invalidate({ __typename: 'User', id: '1' });
      expect(listener).toHaveBeenCalledTimes(1);
      listener.mockClear();

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(cache.readQuery(artifact, {}).stale).toBe(false);

      unsubscribe();
    });

    it('should notify subscriber when only field-level stale clears (identical data)', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.invalidate({ __typename: 'User', id: '1', $field: 'email' });
      expect(listener).toHaveBeenCalledTimes(1);
      listener.mockClear();

      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );
      expect(listener).toHaveBeenCalledTimes(1);
      expect(cache.readQuery(artifact, {}).stale).toBe(false);

      unsubscribe();
    });

    it('should not notify subscriber when writing identical data with no stale', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(listener).not.toHaveBeenCalled();

      unsubscribe();
    });

    it('should handle double invalidation', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.invalidate({ __typename: 'User', id: '1' });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(cache.readQuery(artifact, {}).stale).toBe(true);

      cache.invalidate({ __typename: 'User', id: '1' });
      expect(listener).toHaveBeenCalledTimes(2);
      expect(cache.readQuery(artifact, {}).stale).toBe(true);

      unsubscribe();
    });

    it('should return stale: false after invalidate then clear then fresh write', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.invalidate({ __typename: 'User', id: '1' });
      cache.clear();
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      const result = cache.readQuery(artifact, {});
      expect(result.stale).toBe(false);
      expect(result.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });
    });

    it('should return stale: false when pre-invalidating nonexistent entity then writing it', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.invalidate({ __typename: 'User', id: '999' });
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '999', name: 'Ghost' } });
      const result = cache.readQuery(artifact, {});
      expect(result.stale).toBe(false);
      expect(result.data).toEqual({ user: { __typename: 'User', id: '999', name: 'Ghost' } });
    });

    it('should notify subscribeFragment on entity invalidation', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const fragmentRef = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeFragment(fragmentArtifact, fragmentRef, listener);

      cache.invalidate({ __typename: 'User', id: '1' });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({ type: 'stale' });

      unsubscribe();
    });
  });

  describe('fragment arguments', () => {
    it('readFragment uses fragment vars from fragment ref', () => {
      const cache = new Cache(schema);
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'FragmentSpread',
              name: 'Avatar',
              args: { size: { kind: 'literal', value: 80 } },
              selections: [
                { kind: 'Field', name: 'profilePic', type: 'String', args: { size: { kind: 'literal', value: 80 } } },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', profilePic: 'pic-80.jpg' } });

      const queryResult = cache.readQuery(queryArtifact, {});
      const fragmentRef = (queryResult.data as Record<string, unknown>).user as FragmentRefs<string>;

      expect((fragmentRef as unknown as Record<string, unknown>)[FragmentRefKey]).toBe('User:1');
      expect((fragmentRef as unknown as Record<string, unknown>)[FragmentVarsKey]).toEqual({ Avatar: { size: 80 } });

      const fragmentArtifact = createArtifact('fragment', 'Avatar', [
        { kind: 'Field', name: 'profilePic', type: 'String', args: { size: { kind: 'variable', name: 'size' } } },
      ]);
      expect(cache.readFragment(fragmentArtifact, fragmentRef).data).toEqual({ profilePic: 'pic-80.jpg' });
    });

    it('readFragment without fragment vars is backward compatible', () => {
      const cache = new Cache(schema);
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'FragmentSpread',
              name: 'UserFields',
              selections: [{ kind: 'Field', name: 'name', type: 'String' }],
            },
          ],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const queryResult = cache.readQuery(queryArtifact, {});
      const fragmentRef = (queryResult.data as Record<string, unknown>).user as FragmentRefs<string>;

      const fragmentArtifact = createArtifact('fragment', 'UserFields', [
        { kind: 'Field', name: 'name', type: 'String' },
      ]);
      expect(cache.readFragment(fragmentArtifact, fragmentRef).data).toEqual({ name: 'Alice' });
    });

    it('different fragment args produce different reads', () => {
      const cache = new Cache(schema);
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          alias: 'user1',
          args: { id: { kind: 'literal', value: '1' } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'FragmentSpread',
              name: 'Avatar',
              args: { size: { kind: 'literal', value: 50 } },
              selections: [
                { kind: 'Field', name: 'profilePic', type: 'String', args: { size: { kind: 'literal', value: 50 } } },
              ],
            },
          ],
        },
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          alias: 'user2',
          args: { id: { kind: 'literal', value: '2' } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'FragmentSpread',
              name: 'Avatar',
              args: { size: { kind: 'literal', value: 200 } },
              selections: [
                { kind: 'Field', name: 'profilePic', type: 'String', args: { size: { kind: 'literal', value: 200 } } },
              ],
            },
          ],
        },
      ]);

      cache.writeQuery(
        queryArtifact,
        {},
        {
          user1: { __typename: 'User', id: '1', profilePic: 'pic-50.jpg' },
          user2: { __typename: 'User', id: '2', profilePic: 'pic-200.jpg' },
        },
      );

      const queryResult = cache.readQuery(queryArtifact, {});
      const data = queryResult.data as Record<string, FragmentRefs<string>>;

      const fragmentArtifact = createArtifact('fragment', 'Avatar', [
        { kind: 'Field', name: 'profilePic', type: 'String', args: { size: { kind: 'variable', name: 'size' } } },
      ]);

      const result1 = cache.readFragment(fragmentArtifact, data.user1!);
      const result2 = cache.readFragment(fragmentArtifact, data.user2!);

      expect(result1.data).toEqual({ profilePic: 'pic-50.jpg' });
      expect(result2.data).toEqual({ profilePic: 'pic-200.jpg' });
    });

    it('readFragment resolves operation variables alongside fragment vars', () => {
      const cache = new Cache(schema);
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'FragmentSpread',
              name: 'UserCard',
              args: { picSize: { kind: 'literal', value: 80 } },
              selections: [
                { kind: 'Field', name: 'profilePic', type: 'String', args: { size: { kind: 'literal', value: 80 } } },
                { kind: 'Field', name: 'posts', type: 'String', args: { limit: { kind: 'variable', name: 'limit' } } },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        { limit: 10 },
        {
          user: { __typename: 'User', id: '1', profilePic: 'pic-80.jpg', posts: 'post-list' },
        },
      );

      const queryResult = cache.readQuery(queryArtifact, { limit: 10 });
      const fragmentRef = (queryResult.data as Record<string, unknown>).user as FragmentRefs<string>;

      const fragmentArtifact = createArtifact('fragment', 'UserCard', [
        { kind: 'Field', name: 'profilePic', type: 'String', args: { size: { kind: 'variable', name: 'picSize' } } },
        { kind: 'Field', name: 'posts', type: 'String', args: { limit: { kind: 'variable', name: 'limit' } } },
      ]);

      const fragmentResult = cache.readFragment(fragmentArtifact, fragmentRef);
      expect(fragmentResult.data).toEqual({ profilePic: 'pic-80.jpg', posts: 'post-list' });
    });

    it('same entity with same fragment but different args produces independent reads', () => {
      const cache = new Cache(schema);
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'FragmentSpread',
              name: 'Avatar',
              args: { size: { kind: 'literal', value: 50 } },
              selections: [
                { kind: 'Field', name: 'profilePic', type: 'String', args: { size: { kind: 'literal', value: 50 } } },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', profilePic: 'pic-50.jpg' } });

      const queryResult = cache.readQuery(queryArtifact, {});
      const fragmentRef50 = (queryResult.data as Record<string, unknown>).user as FragmentRefs<string>;

      const queryArtifact2 = createArtifact('query', 'GetUser2', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'FragmentSpread',
              name: 'Avatar',
              args: { size: { kind: 'literal', value: 200 } },
              selections: [
                { kind: 'Field', name: 'profilePic', type: 'String', args: { size: { kind: 'literal', value: 200 } } },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(queryArtifact2, {}, { user: { __typename: 'User', id: '1', profilePic: 'pic-200.jpg' } });

      const queryResult2 = cache.readQuery(queryArtifact2, {});
      const fragmentRef200 = (queryResult2.data as Record<string, unknown>).user as FragmentRefs<string>;

      const fragmentArtifact = createArtifact('fragment', 'Avatar', [
        { kind: 'Field', name: 'profilePic', type: 'String', args: { size: { kind: 'variable', name: 'size' } } },
      ]);

      const result50 = cache.readFragment(fragmentArtifact, fragmentRef50);
      const result200 = cache.readFragment(fragmentArtifact, fragmentRef200);

      expect(result50.data).toEqual({ profilePic: 'pic-50.jpg' });
      expect(result200.data).toEqual({ profilePic: 'pic-200.jpg' });
    });
  });

  describe('union type with entity types and inline fragments', () => {
    const unionSchema: SchemaMeta = {
      entities: {
        Entity: { keyFields: ['id'] },
        Post: { keyFields: ['id'] },
        Folder: { keyFields: ['id'] },
        Site: { keyFields: ['id'] },
      },
      inputs: {},
      scalars: {},
    };

    it('should not return partial when union field has non-matching entity type', () => {
      const cache = new Cache(unionSchema);
      const artifact = createArtifact('query', 'GetEntity', [
        {
          kind: 'Field',
          name: 'entity',
          type: 'Entity',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'site',
              type: 'Site',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                {
                  kind: 'Field',
                  name: 'entities',
                  type: '[Entity]',
                  selections: [
                    { kind: 'Field', name: '__typename', type: 'String' },
                    { kind: 'Field', name: 'id', type: 'ID' },
                    { kind: 'Field', name: 'slug', type: 'String' },
                    {
                      kind: 'Field',
                      name: 'node',
                      type: 'Node',
                      selections: [
                        { kind: 'Field', name: '__typename', type: 'String' },
                        {
                          kind: 'InlineFragment',
                          on: 'Post',
                          selections: [
                            { kind: 'Field', name: 'id', type: 'ID' },
                            { kind: 'Field', name: 'title', type: 'String' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]);

      const data = {
        entity: {
          __typename: 'Entity',
          id: 'entity-1',
          site: {
            __typename: 'Site',
            id: 'site-1',
            entities: [
              {
                __typename: 'Entity',
                id: 'entity-1',
                slug: 'my-post',
                node: { __typename: 'Post', id: 'post-1', title: 'My Post' },
              },
              {
                __typename: 'Entity',
                id: 'entity-2',
                slug: 'my-folder',
                node: { __typename: 'Folder' },
              },
            ],
          },
        },
      };

      cache.writeQuery(artifact, {}, data);
      const result = cache.readQuery(artifact, {});
      expect(result.data).not.toBeNull();
    });

    it('should not return partial when union field is null for non-matching entity type', () => {
      const cache = new Cache(unionSchema);
      const artifact = createArtifact('query', 'GetEntities', [
        {
          kind: 'Field',
          name: 'entities',
          type: '[Entity]',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'node',
              type: 'Node',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                {
                  kind: 'InlineFragment',
                  on: 'Post',
                  selections: [
                    { kind: 'Field', name: 'id', type: 'ID' },
                    { kind: 'Field', name: 'title', type: 'String' },
                  ],
                },
              ],
            },
          ],
        },
      ]);
      const data = {
        entities: [
          { __typename: 'Entity', id: 'entity-1', node: { __typename: 'Post', id: 'post-1', title: 'Hello' } },
          { __typename: 'Entity', id: 'entity-2', node: { __typename: 'Folder' } },
        ],
      };
      cache.writeQuery(artifact, {}, data);
      const result = cache.readQuery(artifact, {});
      expect(result.data).not.toBeNull();
    });
  });

  describe('edge cases', () => {
    it('should handle empty query selections', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'EmptyQuery', []);
      cache.writeQuery(artifact, {}, {});
      expect(cache.readQuery(artifact, {}).data).toEqual({});
    });

    it('should handle nested entities', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetPost', [
        {
          kind: 'Field',
          name: 'post',
          type: 'Post',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'author',
              type: 'User',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'name', type: 'String' },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          post: {
            __typename: 'Post',
            id: '1',
            author: { __typename: 'User', id: '1', name: 'Alice' },
          },
        },
      );
      expect(cache.readQuery(artifact, {}).data).toEqual({
        post: {
          __typename: 'Post',
          id: '1',
          author: { __typename: 'User', id: '1', name: 'Alice' },
        },
      });
    });

    it('should handle same entity referenced in multiple queries', () => {
      const cache = new Cache(schema);

      const artifact1 = createArtifact('query', 'GetUser1', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);

      const artifact2 = createArtifact('query', 'GetUser2', [
        {
          kind: 'Field',
          name: 'currentUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);

      cache.writeQuery(artifact1, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeQuery(artifact2, {}, { currentUser: { __typename: 'User', id: '1', email: 'alice@example.com' } });

      const listener1 = vi.fn();
      const listener2 = vi.fn();

      cache.subscribeQuery(artifact1, {}, listener1);
      cache.subscribeQuery(artifact2, {}, listener2);

      cache.writeQuery(artifact1, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });

      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(0);
    });

    it('should handle entity with composite key', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetComment', [
        {
          kind: 'Field',
          name: 'comment',
          type: 'Comment',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'postId', type: 'ID' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'text', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { comment: { __typename: 'Comment', postId: '1', id: '1', text: 'Great post!' } });
      expect(cache.readQuery(artifact, {}).data).toEqual({
        comment: { __typename: 'Comment', postId: '1', id: '1', text: 'Great post!' },
      });
    });
  });

  describe('fine-grained reactivity', () => {
    it('T27: nested entity field change emits only changed field patches', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetPost', [
        {
          kind: 'Field',
          name: 'post',
          type: 'Post',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'author',
              type: 'User',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'name', type: 'String' },
                { kind: 'Field', name: 'email', type: 'String' },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          post: {
            __typename: 'Post',
            id: '1',
            author: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' },
          },
        },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(
        artifact,
        {},
        {
          post: {
            __typename: 'Post',
            id: '1',
            author: { __typename: 'User', id: '1', name: 'Bob', email: 'alice@example.com' },
          },
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches.length).toBeGreaterThan(0);
      const namePatch = patches.find(
        (p): p is Extract<Patch, { type: 'set' }> =>
          p.type === 'set' && JSON.stringify(p.path) === JSON.stringify(['post', 'author', 'name']),
      );
      expect(namePatch).toBeDefined();
      expect(namePatch!.value).toBe('Bob');

      const emailPatch = patches.find(
        (p): p is Extract<Patch, { type: 'set' }> =>
          p.type === 'set' && JSON.stringify(p.path) === JSON.stringify(['post', 'author', 'email']),
      );
      expect(emailPatch).toBeUndefined();

      unsubscribe();
    });

    it('T28: embedded object change emits whole-object set patch', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'settings',
              type: 'Settings',
              selections: [
                { kind: 'Field', name: 'theme', type: 'String' },
                { kind: 'Field', name: 'language', type: 'String' },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          user: {
            __typename: 'User',
            id: '1',
            settings: { theme: 'dark', language: 'en' },
          },
        },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(
        artifact,
        {},
        {
          user: {
            __typename: 'User',
            id: '1',
            settings: { theme: 'light', language: 'en' },
          },
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      const setPatch = patches.find(
        (p): p is Extract<Patch, { type: 'set' }> =>
          p.type === 'set' && JSON.stringify(p.path) === JSON.stringify(['user', 'settings']),
      );
      expect(setPatch).toBeDefined();
      const value = setPatch!.value as Record<string, unknown>;
      expect(value.theme).toBe('light');
      expect(value.language).toBe('en');

      unsubscribe();
    });

    it('T29: non-entity array change emits whole-array set patch', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'tags', type: 'String', array: true },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          user: {
            __typename: 'User',
            id: '1',
            tags: ['javascript', 'typescript'],
          },
        },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(
        artifact,
        {},
        {
          user: {
            __typename: 'User',
            id: '1',
            tags: ['javascript', 'typescript', 'graphql'],
          },
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      const setPatch = patches.find(
        (p): p is Extract<Patch, { type: 'set' }> =>
          p.type === 'set' && JSON.stringify(p.path) === JSON.stringify(['user', 'tags']),
      );
      expect(setPatch).toBeDefined();
      expect(setPatch!.value).toEqual(['javascript', 'typescript', 'graphql']);

      unsubscribe();
    });

    it('T30: hydrate then subscribeQuery builds cursors correctly', () => {
      const serverCache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      serverCache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      const snapshot = serverCache.extract();

      const clientCache = new Cache(schema);
      clientCache.hydrate(snapshot);

      const listener = vi.fn();
      const { data, subId, unsubscribe } = clientCache.subscribeQuery(artifact, {}, listener);

      expect(data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(typeof subId).toBe('number');

      clientCache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });
      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches).toContainEqual({ type: 'set', path: ['user', 'name'], value: 'Bob' });

      unsubscribe();
    });

    it('T31: isStale with deeply nested subtree stale', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetPost', [
        {
          kind: 'Field',
          name: 'post',
          type: 'Post',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'author',
              type: 'User',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'name', type: 'String' },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        {
          post: {
            __typename: 'Post',
            id: '1',
            author: { __typename: 'User', id: '1', name: 'Alice' },
          },
        },
      );
      const { subId, unsubscribe } = cache.subscribeQuery(artifact, {}, vi.fn());

      cache.invalidate({ __typename: 'User', id: '1', $field: 'name' });
      expect(cache.isStale(subId)).toBe(true);

      cache.writeQuery(
        artifact,
        {},
        {
          post: {
            __typename: 'Post',
            id: '1',
            author: { __typename: 'User', id: '1', name: 'Alice' },
          },
        },
      );
      expect(cache.isStale(subId)).toBe(false);

      unsubscribe();
    });

    it('T32: circular entity references do not cause infinite loops', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetPost', [
        {
          kind: 'Field',
          name: 'post',
          type: 'Post',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'title', type: 'String' },
            {
              kind: 'Field',
              name: 'author',
              type: 'User',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'name', type: 'String' },
                {
                  kind: 'Field',
                  name: 'posts',
                  type: 'Post',
                  array: true,
                  selections: [
                    { kind: 'Field', name: '__typename', type: 'String' },
                    { kind: 'Field', name: 'id', type: 'ID' },
                    { kind: 'Field', name: 'title', type: 'String' },
                  ],
                },
              ],
            },
          ],
        },
      ]);

      cache.writeQuery(
        artifact,
        {},
        {
          post: {
            __typename: 'Post',
            id: '1',
            title: 'Hello',
            author: {
              __typename: 'User',
              id: '1',
              name: 'Alice',
              posts: [
                { __typename: 'Post', id: '1', title: 'Hello' },
                { __typename: 'Post', id: '2', title: 'World' },
              ],
            },
          },
        },
      );

      const result = cache.readQuery(artifact, {});
      expect(result.data).toEqual({
        post: {
          __typename: 'Post',
          id: '1',
          title: 'Hello',
          author: {
            __typename: 'User',
            id: '1',
            name: 'Alice',
            posts: [
              { __typename: 'Post', id: '1', title: 'Hello' },
              { __typename: 'Post', id: '2', title: 'World' },
            ],
          },
        },
      });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(
        artifact,
        {},
        {
          post: {
            __typename: 'Post',
            id: '1',
            title: 'Hello Updated',
            author: {
              __typename: 'User',
              id: '1',
              name: 'Alice',
              posts: [
                { __typename: 'Post', id: '1', title: 'Hello Updated' },
                { __typename: 'Post', id: '2', title: 'World' },
              ],
            },
          },
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches.length).toBeGreaterThan(0);

      const updated = cache.readQuery(artifact, {});
      expect(updated.data).toEqual({
        post: {
          __typename: 'Post',
          id: '1',
          title: 'Hello Updated',
          author: {
            __typename: 'User',
            id: '1',
            name: 'Alice',
            posts: [
              { __typename: 'Post', id: '1', title: 'Hello Updated' },
              { __typename: 'Post', id: '2', title: 'World' },
            ],
          },
        },
      });

      unsubscribe();
    });

    it('T33: large arrays (100+ items) correctness', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);

      const users = Array.from({ length: 150 }, (_, i) => ({
        __typename: 'User' as const,
        id: String(i),
        name: `User ${i}`,
      }));
      cache.writeQuery(artifact, {}, { users });

      const result = cache.readQuery(artifact, {});
      expect(result.data).toEqual({ users });
      expect((result.data as { users: unknown[] }).users.length).toBe(150);

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      const updatedUsers = users.map((u) => (u.id === '75' ? { ...u, name: 'Updated User 75' } : u));
      cache.writeQuery(artifact, {}, { users: updatedUsers });

      expect(listener).toHaveBeenCalledTimes(1);
      const patches = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches.length).toBeGreaterThan(0);

      const updatedResult = cache.readQuery(artifact, {});
      expect((updatedResult.data as { users: { id: string; name: string }[] }).users[75]!.name).toBe('Updated User 75');

      unsubscribe();
    });

    it('T34: consecutive writeQuery calls produce independent patch emissions', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Charlie' } });

      expect(listener).toHaveBeenCalledTimes(2);
      const patches1 = (listener.mock.calls[0]![0] as CacheNotification & { patches: Patch[] }).patches;
      const patches2 = (listener.mock.calls[1]![0] as CacheNotification & { patches: Patch[] }).patches;
      expect(patches1).toContainEqual({ type: 'set', path: ['user', 'name'], value: 'Bob' });
      expect(patches2).toContainEqual({ type: 'set', path: ['user', 'name'], value: 'Charlie' });

      unsubscribe();
    });

    it('T35: immediate teardown after subscribe cleans up properly', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);
      unsubscribe();

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });
      expect(listener).not.toHaveBeenCalled();

      const listener2 = vi.fn();
      const sub2 = cache.subscribeQuery(artifact, {}, listener2);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Charlie' } });
      expect(listener2).toHaveBeenCalledTimes(1);
      expect(listener).not.toHaveBeenCalled();

      sub2.unsubscribe();
    });
  });

  describe('completeness invariant', () => {
    it('stalls subscription when new entity is missing fields', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: '[User]',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);

      cache.writeQuery(
        artifact,
        {},
        {
          users: [{ __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' }],
        },
      );

      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);

      const mutationArtifact = createArtifact('mutation', 'AddUser', [
        {
          kind: 'Field',
          name: 'addUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);

      cache.writeQuery(
        mutationArtifact,
        {},
        {
          addUser: { __typename: 'User', id: '2', name: 'Bob' },
        },
      );

      expect(listener).not.toHaveBeenCalled();

      const { data } = cache.readQuery(artifact, {});
      expect(data).toEqual({
        users: [{ __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' }],
      });
    });

    it('resolves stalled subscription when missing fields are filled', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: '[User]',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);

      cache.writeQuery(
        artifact,
        {},
        {
          users: [{ __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' }],
        },
      );

      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);

      const mutationArtifact = createArtifact('mutation', 'AddUser', [
        {
          kind: 'Field',
          name: 'addUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        mutationArtifact,
        {},
        {
          addUser: { __typename: 'User', id: '2', name: 'Bob' },
        },
      );
      expect(listener).not.toHaveBeenCalled();

      cache.writeQuery(
        artifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' },
            { __typename: 'User', id: '2', name: 'Bob', email: 'bob@example.com' },
          ],
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        expect(notification.patches.length).toBeGreaterThan(0);
      }
    });

    it('parent completeness includes fragment sub-selections', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsersWithProfile', [
        {
          kind: 'Field',
          name: 'users',
          type: '[User]',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'FragmentSpread',
              name: 'UserProfile',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'name', type: 'String' },
                { kind: 'Field', name: 'email', type: 'String' },
              ],
            },
          ],
        },
      ]);

      cache.writeQuery(
        artifact,
        {},
        {
          users: [{ __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' }],
        },
      );

      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);

      const mutationArtifact = createArtifact('mutation', 'AddUser', [
        {
          kind: 'Field',
          name: 'addUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        mutationArtifact,
        {},
        {
          addUser: { __typename: 'User', id: '2', name: 'Bob' },
        },
      );

      expect(listener).not.toHaveBeenCalled();
    });

    it('scalar changes still delivered while structural change is stalled', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: '[User]',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);

      cache.writeQuery(
        artifact,
        {},
        {
          users: [{ __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' }],
        },
      );

      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);

      const mutationArtifact = createArtifact('mutation', 'AddUser', [
        {
          kind: 'Field',
          name: 'addUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        mutationArtifact,
        {},
        {
          addUser: { __typename: 'User', id: '2', name: 'Bob' },
        },
      );
      expect(listener).not.toHaveBeenCalled();

      const updateArtifact = createArtifact('mutation', 'UpdateUser', [
        {
          kind: 'Field',
          name: 'updateUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        updateArtifact,
        {},
        {
          updateUser: { __typename: 'User', id: '1', name: 'Alice Updated', email: 'alice@example.com' },
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        expect(notification.patches).toContainEqual({
          type: 'set',
          path: ['users', 0, 'name'],
          value: 'Alice Updated',
        });
      }
    });

    it('readFragment is non-null after parent delivers data', () => {
      const cache = new Cache(schema);
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            {
              kind: 'FragmentSpread',
              name: 'UserInfo',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'name', type: 'String' },
              ],
            },
          ],
        },
      ]);

      cache.writeQuery(
        queryArtifact,
        {},
        {
          user: { __typename: 'User', id: '1', name: 'Alice' },
        },
      );

      const { data: queryData } = cache.readQuery(queryArtifact, {});
      expect(queryData).not.toBeNull();

      const user = (queryData as { user: Record<string, unknown> }).user;
      const fragmentRef = { [FragmentRefKey]: user[FragmentRefKey] } as unknown as FragmentRefs<never>;

      const fragmentArtifact = createArtifact('fragment', 'UserInfo', [
        { kind: 'Field', name: '__typename', type: 'String' },
        { kind: 'Field', name: 'id', type: 'ID' },
        { kind: 'Field', name: 'name', type: 'String' },
      ]);

      const { data: fragmentData } = cache.readFragment(fragmentArtifact, fragmentRef);
      expect(fragmentData).not.toBeNull();
      expect(fragmentData).toEqual(expect.objectContaining({ __typename: 'User', id: '1', name: 'Alice' }));
    });
  });

  describe('CoW optimistic', () => {
    const userSelections: Artifact['selections'] = [
      {
        kind: 'Field',
        name: 'user',
        type: 'User',
        selections: [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'Field', name: 'name', type: 'String' },
        ],
      },
    ];

    it('writeOptimistic delivers patches immediately', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', userSelections);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);

      cache.writeOptimistic('mut-1', artifact, {}, { user: { __typename: 'User', id: '1', name: 'Optimistic' } });

      expect(listener).toHaveBeenCalledTimes(1);
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        expect(notification.patches).toContainEqual({
          type: 'set',
          path: ['user', 'name'],
          value: 'Optimistic',
        });
      }
    });

    it('removeOptimistic rolls back and delivers correct patches', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', userSelections);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);

      cache.writeOptimistic('mut-1', artifact, {}, { user: { __typename: 'User', id: '1', name: 'Optimistic' } });
      expect(listener).toHaveBeenCalledTimes(1);
      listener.mockClear();

      cache.removeOptimistic('mut-1');

      expect(listener).toHaveBeenCalledTimes(1);
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        expect(notification.patches).toContainEqual({
          type: 'set',
          path: ['user', 'name'],
          value: 'Alice',
        });
      }
    });

    it('stacked optimistic: removing earlier entry skips fields overwritten by later', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', userSelections);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Original' } });

      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);

      cache.writeOptimistic('mut-A', artifact, {}, { user: { __typename: 'User', id: '1', name: 'OptA' } });
      expect(listener).toHaveBeenCalledTimes(1);
      listener.mockClear();

      cache.writeOptimistic('mut-B', artifact, {}, { user: { __typename: 'User', id: '1', name: 'OptB' } });
      expect(listener).toHaveBeenCalledTimes(1);
      listener.mockClear();

      cache.removeOptimistic('mut-A');
      expect(listener).not.toHaveBeenCalled();

      const { data } = cache.readQuery(artifact, {});
      expect(data).toEqual({ user: { __typename: 'User', id: '1', name: 'OptB' } });

      cache.removeOptimistic('mut-B');
      expect(listener).toHaveBeenCalledTimes(1);
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        expect(notification.patches).toContainEqual({
          type: 'set',
          path: ['user', 'name'],
          value: 'Original',
        });
      }
    });

    it('optimistic + real response transition', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', userSelections);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);

      cache.writeOptimistic('mut-1', artifact, {}, { user: { __typename: 'User', id: '1', name: 'Optimistic' } });
      expect(listener).toHaveBeenCalledTimes(1);
      listener.mockClear();

      cache.removeOptimistic('mut-1');
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Server Response' } });

      const calls = listener.mock.calls.map((c) => c[0] as CacheNotification);
      const patchCalls = calls.filter((n) => n.type === 'patch');
      expect(patchCalls.length).toBeGreaterThanOrEqual(1);

      const { data } = cache.readQuery(artifact, {});
      expect(data).toEqual({ user: { __typename: 'User', id: '1', name: 'Server Response' } });
    });
  });

  describe('entity pointer swap', () => {
    it.each([
      [
        'an entity with a fragment',
        [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'FragmentSpread', name: 'UserName', selections: [{ kind: 'Field', name: 'name', type: 'String' }] },
        ],
        { __typename: 'User', id: '1', name: 'Alice' },
        { __typename: 'User', id: '2', name: 'Bob' },
        { __typename: 'User', id: '2', [FragmentRefKey]: 'User:2', [FragmentVarsKey]: { UserName: {} } },
      ],
      [
        'an entity of another type',
        [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'InlineFragment', on: 'User', selections: [{ kind: 'Field', name: 'name', type: 'String' }] },
          { kind: 'InlineFragment', on: 'Post', selections: [{ kind: 'Field', name: 'title', type: 'String' }] },
        ],
        { __typename: 'User', id: '1', name: 'Alice' },
        { __typename: 'Post', id: '1', title: 'Hello' },
        { __typename: 'Post', id: '1', title: 'Hello' },
      ],
    ] satisfies [string, Selection[], object, object, object][])(
      'should replace the data of %s',
      (_, selections, before, after, expected) => {
        const cache = new Cache(schema);
        const artifact = createArtifact('query', 'GetNode', [
          { kind: 'Field', name: 'node', type: 'Node', selections },
        ]);
        cache.writeQuery(artifact, {}, { node: before });

        let data: unknown;
        data = cache.subscribeQuery(artifact, {}, (notification) => {
          if (notification.type === 'patch') data = applyPatchesImmutable(data, notification.patches);
        }).data;
        cache.writeQuery(artifact, {}, { node: after });

        expect(data).toEqual({ node: expected });
        expect(data).toEqual(cache.readQuery(artifact, {}).data);
      },
    );

    it('should update storage when entity link pointer changes to different entity', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '2', name: 'Bob' } });

      expect(cache.readQuery(artifact, {}).data).toEqual({
        user: { __typename: 'User', id: '2', name: 'Bob' },
      });

      unsubscribe();
    });

    it('should emit patches when entity link pointer changes to different entity', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '2', name: 'Bob' } });

      expect(listener).toHaveBeenCalledTimes(1);
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        let data: unknown = { user: { __typename: 'User', id: '1', name: 'Alice' } };
        const root = applyPatchesMutable(data, notification.patches);
        if (root !== undefined) data = root;
        expect(data).toEqual({ user: { __typename: 'User', id: '2', name: 'Bob' } });
      }

      unsubscribe();
    });

    it('should emit patches when a nested entity link is replaced by another entity', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'favoritePost',
              type: 'Post',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'title', type: 'String' },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '10', title: 'Old' } } },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '20', title: 'New' } } },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        let data: unknown = {
          user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '10', title: 'Old' } },
        };
        const root = applyPatchesMutable(data, notification.patches);
        if (root !== undefined) data = root;
        expect(data).toEqual({
          user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '20', title: 'New' } },
        });
      }

      unsubscribe();
    });

    it('should clear stale flag when a link field is rewritten with the same entity', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'favoritePost',
              type: 'Post',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'title', type: 'String' },
              ],
            },
          ],
        },
      ]);
      const data = {
        user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '10', title: 'Old' } },
      };
      cache.writeQuery(artifact, {}, data);

      const { subId, unsubscribe } = cache.subscribeQuery(artifact, {}, vi.fn());

      cache.invalidate({ __typename: 'User', id: '1', $field: 'favoritePost' });
      expect(cache.isStale(subId)).toBe(true);

      cache.writeQuery(artifact, {}, data);
      expect(cache.isStale(subId)).toBe(false);

      unsubscribe();
    });

    it('should emit patch when entity pointer changes from null to entity', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: null });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '2', name: 'Bob' } });

      expect(listener).toHaveBeenCalledTimes(1);
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        const setPatch = notification.patches.find(
          (p): p is Extract<Patch, { type: 'set' }> =>
            p.type === 'set' && JSON.stringify(p.path) === JSON.stringify(['user']),
        );
        expect(setPatch).toBeDefined();
        expect(setPatch!.value).toEqual({ __typename: 'User', id: '2', name: 'Bob' });
      }

      expect(cache.readQuery(artifact, {}).data).toEqual({
        user: { __typename: 'User', id: '2', name: 'Bob' },
      });

      unsubscribe();
    });
  });

  describe('entity link creation after materialization', () => {
    const artifactSelections: Artifact['selections'] = [
      {
        kind: 'Field',
        name: 'user',
        type: 'User',
        selections: [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          {
            kind: 'Field',
            name: 'favoritePost',
            type: 'Post',
            selections: [
              { kind: 'Field', name: '__typename', type: 'String' },
              { kind: 'Field', name: 'id', type: 'ID' },
              { kind: 'Field', name: 'title', type: 'String' },
            ],
          },
        ],
      },
    ];

    it('should notify scalar changes on an entity linked after materialization with null', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', artifactSelections);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', favoritePost: null } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      // null → newly created entity link
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '10', title: 'Old' } } },
      );
      expect(listener).toHaveBeenCalledTimes(1);

      // scalar-only change on the newly linked entity (link unchanged)
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '10', title: 'New' } } },
      );
      expect(listener).toHaveBeenCalledTimes(2);
      const notification = listener.mock.calls[1]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        expect(notification.patches).toContainEqual({
          type: 'set',
          path: ['user', 'favoritePost', 'title'],
          value: 'New',
        });
      }

      unsubscribe();

      // a freshly materialized subscriber receives subsequent changes
      const listener2 = vi.fn();
      const { unsubscribe: unsubscribe2 } = cache.subscribeQuery(artifact, {}, listener2);
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '10', title: 'Newer' } } },
      );
      expect(listener2).toHaveBeenCalledTimes(1);

      unsubscribe2();
    });

    it('should notify scalar changes on an entity relinked after the link was removed', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', artifactSelections);

      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '10', title: 'Old' } } },
      );

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      // link → null
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', favoritePost: null } });
      expect(listener).toHaveBeenCalledTimes(1);

      // null → same entity relinked
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '10', title: 'Old' } } },
      );
      expect(listener).toHaveBeenCalledTimes(2);

      // scalar-only change on the relinked entity
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '10', title: 'New' } } },
      );
      expect(listener).toHaveBeenCalledTimes(3);

      unsubscribe();
    });

    it('should notify scalar changes on entities in an array linked after materialization with null', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'posts',
              type: 'Post',
              array: true,
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'title', type: 'String' },
              ],
            },
          ],
        },
      ]);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', posts: null } });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      // null → array of newly created entities
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', posts: [{ __typename: 'Post', id: '10', title: 'Old' }] } },
      );
      expect(listener).toHaveBeenCalledTimes(1);

      // scalar-only change on an entity in the array (links unchanged)
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', posts: [{ __typename: 'Post', id: '10', title: 'New' }] } },
      );
      expect(listener).toHaveBeenCalledTimes(2);

      unsubscribe();
    });
  });

  describe('stalled subscription cursor refresh', () => {
    it('should keep invalidate reachable while a subscription stays partially filled', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);

      const listener = vi.fn();
      const { subId, unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      // email is still missing after this write, so the subscription stays stalled
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      listener.mockClear();

      cache.invalidate({ __typename: 'User', id: '1', $field: 'name' });

      expect(cache.isStale(subId)).toBe(true);
      expect(listener).toHaveBeenCalledWith({ type: 'stale' });

      unsubscribe();
    });
  });

  describe('subscribeFragment incomplete trace', () => {
    it('should be called once when the missing fields are filled', () => {
      const cache = new Cache(schema);
      const basicQueryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(basicQueryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
        { kind: 'Field' as const, name: 'email', type: 'String' },
      ];
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const fragmentRef = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;

      const listener = vi.fn();
      const { data, unsubscribe } = cache.subscribeFragment(fragmentArtifact, fragmentRef, listener);

      expect(data).toBeNull();

      const fullQueryArtifact = createArtifact('query', 'GetUserFull', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        fullQueryArtifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );

      expect(listener).toHaveBeenCalledTimes(1);

      const readResult = cache.readFragment(fragmentArtifact, fragmentRef);
      expect(readResult.data).toEqual({
        __typename: 'User',
        id: '1',
        name: 'Alice',
        email: 'alice@example.com',
      });

      unsubscribe();
    });
  });

  describe('stale clear + value change simultaneous', () => {
    it('should produce exactly one patch notification when stale is cleared and value changes at the same time', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { subId, unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.invalidate({ __typename: 'User', id: '1', $field: 'name' });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({ type: 'stale' });
      expect(cache.isStale(subId)).toBe(true);
      listener.mockClear();

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });

      expect(listener).toHaveBeenCalledTimes(1);
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        expect(notification.patches).toContainEqual({ type: 'set', path: ['user', 'name'], value: 'Bob' });
      }

      expect(cache.readQuery(artifact, {}).stale).toBe(false);

      unsubscribe();
    });

    it('should clear stale and notify when identical data is written to stale field', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      const listener = vi.fn();
      const { subId, unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.invalidate({ __typename: 'User', id: '1', $field: 'name' });
      expect(cache.isStale(subId)).toBe(true);
      listener.mockClear();

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith({ type: 'stale' });
      expect(cache.isStale(subId)).toBe(false);

      unsubscribe();
    });
  });

  describe('writeOptimistic two layers different fields', () => {
    it('should independently manage optimistic layers affecting different fields', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@x.com' } });

      const nameArtifact = createArtifact('mutation', 'UpdateName', [
        {
          kind: 'Field',
          name: 'updateUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const emailArtifact = createArtifact('mutation', 'UpdateEmail', [
        {
          kind: 'Field',
          name: 'updateUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);

      cache.writeOptimistic('op-1', nameArtifact, {}, { updateUser: { __typename: 'User', id: '1', name: 'Bob' } });
      cache.writeOptimistic(
        'op-2',
        emailArtifact,
        {},
        { updateUser: { __typename: 'User', id: '1', email: 'bob@x.com' } },
      );

      expect(cache.readQuery(artifact, {}).data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Bob', email: 'bob@x.com' },
      });

      cache.removeOptimistic('op-1');
      expect(cache.readQuery(artifact, {}).data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Alice', email: 'bob@x.com' },
      });

      cache.removeOptimistic('op-2');
      expect(cache.readQuery(artifact, {}).data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@x.com' },
      });
    });
  });

  describe('isStale edge cases', () => {
    it('should return false for non-existent subId', () => {
      const cache = new Cache(schema);
      expect(cache.isStale(99_999)).toBe(false);
    });

    it('should return false after unsubscribe', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      const { subId, unsubscribe } = cache.subscribeQuery(artifact, {}, vi.fn());

      cache.invalidate({ __typename: 'User', id: '1' });
      expect(cache.isStale(subId)).toBe(true);

      unsubscribe();
      expect(cache.isStale(subId)).toBe(false);
    });
  });

  describe('hydrate merge behavior', () => {
    it('should merge hydrated snapshot over existing data preserving fields not in snapshot', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );

      const snapshotCache = new Cache(schema);
      const nameOnlyArtifact = createArtifact('query', 'GetUserName', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      snapshotCache.writeQuery(nameOnlyArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Bob' } });
      const snapshot = snapshotCache.extract();

      cache.hydrate(snapshot);

      const result = cache.readQuery(artifact, {});
      expect(result.data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Bob', email: 'alice@example.com' },
      });
    });

    it('should deep merge embedded objects preserving fields not in snapshot', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'profile',
              type: 'Profile',
              selections: [
                { kind: 'Field', name: 'bio', type: 'String' },
                { kind: 'Field', name: 'avatar', type: 'String' },
              ],
            },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', profile: { bio: 'hello', avatar: 'pic.png' } } },
      );

      const snapshotCache = new Cache(schema);
      const bioOnlyArtifact = createArtifact('query', 'GetUserBio', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'profile',
              type: 'Profile',
              selections: [{ kind: 'Field', name: 'bio', type: 'String' }],
            },
          ],
        },
      ]);
      snapshotCache.writeQuery(
        bioOnlyArtifact,
        {},
        { user: { __typename: 'User', id: '1', profile: { bio: 'updated' } } },
      );
      const snapshot = snapshotCache.extract();

      cache.hydrate(snapshot);

      const result = cache.readQuery(artifact, {});
      expect(result.data).toEqual({
        user: { __typename: 'User', id: '1', profile: { bio: 'updated', avatar: 'pic.png' } },
      });
    });
  });

  describe('extract captures optimistic state + stale not preserved', () => {
    it('should capture optimistic value in extract and not preserve stale state on hydrate', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const mutationArtifact = createArtifact('mutation', 'UpdateUser', [
        {
          kind: 'Field',
          name: 'updateUser',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);

      cache.writeQuery(artifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeOptimistic(
        'op-1',
        mutationArtifact,
        {},
        { updateUser: { __typename: 'User', id: '1', name: 'Optimistic' } },
      );

      const snapshot1 = cache.extract();
      const raw1 = snapshot1 as unknown as { storage: Record<string, Record<string, unknown>> };
      expect(raw1.storage['User:1']?.['name@{}']).toBe('Optimistic');

      cache.invalidate({ __typename: 'User', id: '1' });
      const snapshot2 = cache.extract();

      const freshCache = new Cache(schema);
      freshCache.hydrate(snapshot2);
      const result = freshCache.readQuery(artifact, {});
      expect(result.stale).toBe(false);
    });
  });

  describe('subscribeFragments edge cases', () => {
    it('should handle empty array and never call listener', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);

      const listener = vi.fn();
      const unsubscribe = cache.subscribeFragments(fragmentArtifact, [], listener);

      expect(typeof unsubscribe).toBe('function');

      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      expect(listener).not.toHaveBeenCalled();

      unsubscribe();
    });

    it('should call listener for each fragment when both update in same write', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUsers', [
        {
          kind: 'Field',
          name: 'users',
          type: 'User',
          array: true,
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice' },
            { __typename: 'User', id: '2', name: 'Bob' },
          ],
        },
      );

      const queryResult = cache.readQuery(queryArtifact, {}).data as { users: FragmentRefs<string>[] };
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const listener = vi.fn();
      const unsubscribe = cache.subscribeFragments(fragmentArtifact, queryResult.users, listener);

      cache.writeQuery(
        queryArtifact,
        {},
        {
          users: [
            { __typename: 'User', id: '1', name: 'Alice Updated' },
            { __typename: 'User', id: '2', name: 'Bob Updated' },
          ],
        },
      );

      expect(listener).toHaveBeenCalledTimes(2);

      unsubscribe();
    });
  });

  describe('subscribeFragment initial stale', () => {
    it('should return stale: true when entity is already invalidated before subscribing', () => {
      const cache = new Cache(schema);
      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];
      const queryArtifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
        },
      ]);
      cache.writeQuery(queryArtifact, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });

      cache.invalidate({ __typename: 'User', id: '1' });

      const fragmentRef = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
      const fragmentArtifact = createArtifact('fragment', 'UserFragment', fragmentSelections);
      const { data, stale, unsubscribe } = cache.subscribeFragment(fragmentArtifact, fragmentRef, vi.fn());

      expect(stale).toBe(true);
      expect(data).toEqual({ __typename: 'User', id: '1', name: 'Alice' });

      unsubscribe();
    });
  });

  describe('readQuery variable isolation', () => {
    it('should return null when reading with different variables than written', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetPosts', [
        {
          kind: 'Field',
          name: 'posts',
          type: 'Post',
          args: { limit: { kind: 'variable', name: 'limit' } },
          array: true,
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'title', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact, { limit: 10 }, { posts: [{ __typename: 'Post', id: '1', title: 'Hello' }] });

      const result = cache.readQuery(artifact, { limit: 5 });
      expect(result.data).toBeNull();
    });
  });

  describe('clear then old unsubscribe safety', () => {
    it('should not throw when calling unsubscribe after clear and should not notify old listener', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetName', [{ kind: 'Field', name: 'name', type: 'String' }]);
      cache.writeQuery(artifact, {}, { name: 'Alice' });

      const listener = vi.fn();
      const { unsubscribe } = cache.subscribeQuery(artifact, {}, listener);

      cache.clear();
      listener.mockClear();

      expect(() => unsubscribe()).not.toThrow();

      cache.writeQuery(artifact, {}, { name: 'Bob' });
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('invalidate edge cases', () => {
    it('should invalidate specific field with $args on entity target', () => {
      const cache = new Cache(schema);
      const artifact = createArtifact('query', 'GetUser', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'name',
              type: 'String',
              args: { format: { kind: 'literal', value: 'short' } },
            },
            { kind: 'Field', name: 'email', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(
        artifact,
        {},
        { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
      );

      cache.invalidate({ __typename: 'User', id: '1', $field: 'name', $args: { format: 'short' } });

      const result = cache.readQuery(artifact, {});
      expect(result.stale).toBe(true);
      expect(result.data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' },
      });
    });

    it('should fall back to typename-wide prefix scan when keyFields missing in target', () => {
      const cache = new Cache(schema);
      const artifact1 = createArtifact('query', 'GetUser1', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      const artifact2 = createArtifact('query', 'GetUser2', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          args: { id: { kind: 'literal', value: '2' } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ]);
      cache.writeQuery(artifact1, {}, { user: { __typename: 'User', id: '1', name: 'Alice' } });
      cache.writeQuery(artifact2, {}, { user: { __typename: 'User', id: '2', name: 'Bob' } });

      cache.invalidate({ __typename: 'User' });

      expect(cache.readQuery(artifact1, {}).stale).toBe(true);
      expect(cache.readQuery(artifact2, {}).stale).toBe(true);
    });
  });

  describe('scalar patch path through FragmentSpread boundary', () => {
    it('should not produce scalar patches with paths crossing FragmentSpread boundaries', () => {
      const cache = new Cache(schema);

      // Query: { me { id, posts { id, ...PostFragment } } }
      const queryArtifact = createArtifact('query', 'TestQuery', [
        {
          kind: 'Field',
          name: 'me',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'String' },
            {
              kind: 'Field',
              name: 'posts',
              type: 'Post',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'String' },
                {
                  kind: 'FragmentSpread',
                  name: 'PostFragment',
                  selections: [
                    { kind: 'Field', name: '__typename', type: 'String' },
                    { kind: 'Field', name: 'id', type: 'String' },
                    {
                      kind: 'Field',
                      name: 'comments',
                      type: 'Comment',
                      selections: [
                        { kind: 'Field', name: '__typename', type: 'String' },
                        { kind: 'Field', name: 'postId', type: 'String' },
                        { kind: 'Field', name: 'id', type: 'String' },
                        { kind: 'Field', name: 'text', type: 'String' },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]);

      // Fragment: PostFragment on Post { id, comments { postId, id, body } }
      const postFragmentArtifact = createArtifact('fragment', 'PostFragment', [
        { kind: 'Field', name: '__typename', type: 'String' },
        { kind: 'Field', name: 'id', type: 'String' },
        {
          kind: 'Field',
          name: 'comments',
          type: 'Comment',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'postId', type: 'String' },
            { kind: 'Field', name: 'id', type: 'String' },
            { kind: 'Field', name: 'text', type: 'String' },
          ],
        },
      ]);

      // Write initial data
      cache.writeQuery(
        queryArtifact,
        {},
        {
          me: {
            __typename: 'User',
            id: 'u1',
            posts: [
              {
                __typename: 'Post',
                id: 'p1',
                comments: [
                  { __typename: 'Comment', postId: 'p1', id: 'c1', text: 'hello' },
                  { __typename: 'Comment', postId: 'p1', id: 'c2', text: 'world' },
                ],
              },
            ],
          },
        },
      );

      // Subscribe query
      const queryPatches: Patch[] = [];
      const { data: queryData, unsubscribe: unsubQuery } = cache.subscribeQuery(queryArtifact, {}, (notification) => {
        if (notification.type === 'patch') {
          queryPatches.push(...notification.patches);
        }
      });

      // Subscribe fragment via FragmentRef from query data
      const postRef = (queryData as unknown as { me: { posts: FragmentRefs<string>[] } }).me.posts[0]!;
      const fragmentPatches: Patch[] = [];
      const { unsubscribe: unsubFragment } = cache.subscribeFragment(postFragmentArtifact, postRef, (notification) => {
        if (notification.type === 'patch') {
          fragmentPatches.push(...notification.patches);
        }
      });

      // Mutation changes comment body (scalar change only, no structural change)
      cache.writeQuery(
        createArtifact('mutation', 'UpdateComment', [
          {
            kind: 'Field',
            name: 'updateComment',
            type: 'Comment',
            selections: [
              { kind: 'Field', name: '__typename', type: 'String' },
              { kind: 'Field', name: 'postId', type: 'String' },
              { kind: 'Field', name: 'id', type: 'String' },
              { kind: 'Field', name: 'text', type: 'String' },
            ],
          },
        ]),
        {},
        { updateComment: { __typename: 'Comment', postId: 'p1', id: 'c1', text: 'updated' } },
      );

      // Query patches should NOT contain paths crossing FragmentSpread boundary
      // The query's denormalized data has posts[0] as a FragmentRef,
      // so path like ["me", "posts", 0, "comments", ...] is invalid
      for (const patch of queryPatches) {
        if (patch.type === 'set') {
          let current: unknown = queryData;
          for (let i = 0; i < patch.path.length - 1; i++) {
            current = (current as Record<string | number, unknown>)?.[patch.path[i]!];
            expect(current).toBeDefined();
          }
        }
      }

      // Fragment patches should work correctly
      expect(fragmentPatches).toHaveLength(1);
      expect(fragmentPatches[0]).toEqual({
        type: 'set',
        path: ['comments', 0, 'text'],
        value: 'updated',
      });

      // Additionally verify applyPatchesMutable doesn't crash
      if (queryPatches.length > 0) {
        const cloned = structuredClone(queryData);
        expect(() => applyPatchesMutable(cloned, queryPatches)).not.toThrow();
      }

      unsubFragment();
      unsubQuery();
    });
  });

  describe('mutation writing entity that also appears in a sibling array', () => {
    it('should not produce duplicate entries when mutation creates entity and returns updated parent array', () => {
      const cache = new Cache(schema);

      // Selections shared by both query and mutation for User.posts
      const postSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'title', type: 'String' },
      ];

      // Query: user(id) { posts { id, title } }
      const queryArtifact = createArtifact('query', 'GetUserPosts', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          args: { id: { kind: 'variable', name: 'userId' } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            {
              kind: 'Field',
              name: 'posts',
              type: 'Post',
              array: true,
              selections: postSelections,
            },
          ],
        },
      ]);

      // Step 1: Write initial query data — user with 2 posts
      cache.writeQuery(
        queryArtifact,
        { userId: '1' },
        {
          user: {
            __typename: 'User',
            id: '1',
            name: 'Alice',
            posts: [
              { __typename: 'Post', id: '1', title: 'Post 1' },
              { __typename: 'Post', id: '2', title: 'Post 2' },
            ],
          },
        },
      );

      // Step 2: Subscribe to the query
      const patches: Patch[] = [];
      const { data: initialData, unsubscribe } = cache.subscribeQuery(
        queryArtifact,
        { userId: '1' },
        (notification) => {
          if (notification.type === 'patch') {
            patches.push(...notification.patches);
          }
        },
      );

      expect(initialData).toEqual({
        user: {
          __typename: 'User',
          id: '1',
          name: 'Alice',
          posts: [
            { __typename: 'Post', id: '1', title: 'Post 1' },
            { __typename: 'Post', id: '2', title: 'Post 2' },
          ],
        },
      });

      // Step 3: Mutation creates Post 3 and returns the author's updated posts list.
      // Post 3 appears BOTH as `createPost` (top-level) AND inside `createPost.author.posts`.
      const mutationArtifact = createArtifact('mutation', 'CreatePost', [
        {
          kind: 'Field',
          name: 'createPost',
          type: 'Post',
          selections: [
            ...postSelections,
            {
              kind: 'Field',
              name: 'author',
              type: 'User',
              selections: [
                { kind: 'Field', name: '__typename', type: 'String' },
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'name', type: 'String' },
                {
                  kind: 'Field',
                  name: 'posts',
                  type: 'Post',
                  array: true,
                  selections: postSelections,
                },
              ],
            },
          ],
        },
      ]);

      cache.writeQuery(
        mutationArtifact,
        {},
        {
          createPost: {
            __typename: 'Post',
            id: '3',
            title: 'Post 3',
            author: {
              __typename: 'User',
              id: '1',
              name: 'Alice',
              posts: [
                { __typename: 'Post', id: '1', title: 'Post 1' },
                { __typename: 'Post', id: '2', title: 'Post 2' },
                { __typename: 'Post', id: '3', title: 'Post 3' },
              ],
            },
          },
        },
      );

      // Step 4: Verify subscription received correct patches and data has no duplicates
      expect(patches.length).toBeGreaterThan(0);

      // Apply patches to initial data and verify no duplicates
      const data = structuredClone(initialData);
      for (const patch of patches) {
        if (patch.type === 'set') {
          let target = data as Record<string | number, unknown>;
          for (let i = 0; i < patch.path.length - 1; i++) {
            target = target[patch.path[i]!] as Record<string | number, unknown>;
          }
          target[patch.path.at(-1)!] = patch.value;
        } else if (patch.type === 'splice') {
          let target = data as Record<string | number, unknown>;
          for (const segment of patch.path) {
            target = target[segment] as Record<string | number, unknown>;
          }
          (target as unknown as unknown[]).splice(patch.index, patch.deleteCount, ...patch.items);
        } else if (patch.type === 'swap') {
          let target = data as Record<string | number, unknown>;
          for (const segment of patch.path) {
            target = target[segment] as Record<string | number, unknown>;
          }
          const arr = target as unknown as unknown[];
          [arr[patch.i], arr[patch.j]] = [arr[patch.j], arr[patch.i]];
        }
      }

      const posts = (data as { user: { posts: { id: string }[] } }).user.posts;
      const postIds = posts.map((p) => p.id);

      // No duplicate IDs
      expect(postIds).toEqual([...new Set(postIds)]);

      // Correct final state
      expect(posts).toEqual([
        { __typename: 'Post', id: '1', title: 'Post 1' },
        { __typename: 'Post', id: '2', title: 'Post 2' },
        { __typename: 'Post', id: '3', title: 'Post 3' },
      ]);

      // Also verify readQuery returns consistent data
      const readResult = cache.readQuery(queryArtifact, { userId: '1' });
      expect(readResult.data).toEqual({
        user: {
          __typename: 'User',
          id: '1',
          name: 'Alice',
          posts: [
            { __typename: 'Post', id: '1', title: 'Post 1' },
            { __typename: 'Post', id: '2', title: 'Post 2' },
            { __typename: 'Post', id: '3', title: 'Post 3' },
          ],
        },
      });

      unsubscribe();
    });

    it('should not produce duplicate entries when mutation uses InlineFragment (union type) to return updated array', () => {
      const cache = new Cache(schema);

      const postSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'title', type: 'String' },
      ];

      // Query: user(id) { posts { id, title } }
      const queryArtifact = createArtifact('query', 'GetUserPosts', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          args: { id: { kind: 'variable', name: 'userId' } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            {
              kind: 'Field',
              name: 'posts',
              type: 'Post',
              array: true,
              selections: postSelections,
            },
          ],
        },
      ]);

      // Initial data: user with 2 posts
      cache.writeQuery(
        queryArtifact,
        { userId: '1' },
        {
          user: {
            __typename: 'User',
            id: '1',
            name: 'Alice',
            posts: [
              { __typename: 'Post', id: '1', title: 'Post 1' },
              { __typename: 'Post', id: '2', title: 'Post 2' },
            ],
          },
        },
      );

      // Subscribe
      const patches: Patch[] = [];
      const { data: initialData, unsubscribe } = cache.subscribeQuery(
        queryArtifact,
        { userId: '1' },
        (notification) => {
          if (notification.type === 'patch') {
            patches.push(...notification.patches);
          }
        },
      );

      // Mutation uses InlineFragment (union type pattern) to return updated array.
      // This mirrors: container { ... on User { id, posts { ... } } }
      // where container is a union type and Post 3 also appears at createPost top level.
      const mutationArtifact = createArtifact('mutation', 'CreatePost', [
        {
          kind: 'Field',
          name: 'createPost',
          type: 'Post',
          selections: [
            ...postSelections,
            {
              kind: 'Field',
              name: 'container',
              type: 'User',
              selections: [
                {
                  kind: 'InlineFragment',
                  on: 'User',
                  selections: [
                    { kind: 'Field', name: '__typename', type: 'String' },
                    { kind: 'Field', name: 'id', type: 'ID' },
                    { kind: 'Field', name: 'name', type: 'String' },
                    {
                      kind: 'Field',
                      name: 'posts',
                      type: 'Post',
                      array: true,
                      selections: postSelections,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]);

      cache.writeQuery(
        mutationArtifact,
        {},
        {
          createPost: {
            __typename: 'Post',
            id: '3',
            title: 'Post 3',
            container: {
              __typename: 'User',
              id: '1',
              name: 'Alice',
              posts: [
                { __typename: 'Post', id: '1', title: 'Post 1' },
                { __typename: 'Post', id: '2', title: 'Post 2' },
                { __typename: 'Post', id: '3', title: 'Post 3' },
              ],
            },
          },
        },
      );

      expect(patches.length).toBeGreaterThan(0);

      // Apply patches to initial data
      const data = structuredClone(initialData);
      for (const patch of patches) {
        if (patch.type === 'set') {
          let target = data as Record<string | number, unknown>;
          for (let i = 0; i < patch.path.length - 1; i++) {
            target = target[patch.path[i]!] as Record<string | number, unknown>;
          }
          target[patch.path.at(-1)!] = patch.value;
        } else if (patch.type === 'splice') {
          let target = data as Record<string | number, unknown>;
          for (const segment of patch.path) {
            target = target[segment] as Record<string | number, unknown>;
          }
          (target as unknown as unknown[]).splice(patch.index, patch.deleteCount, ...patch.items);
        } else if (patch.type === 'swap') {
          let target = data as Record<string | number, unknown>;
          for (const segment of patch.path) {
            target = target[segment] as Record<string | number, unknown>;
          }
          const arr = target as unknown as unknown[];
          [arr[patch.i], arr[patch.j]] = [arr[patch.j], arr[patch.i]];
        }
      }

      const posts = (data as { user: { posts: { id: string }[] } }).user.posts;
      const postIds = posts.map((p) => p.id);

      // No duplicate IDs
      expect(postIds).toEqual([...new Set(postIds)]);

      // Correct final state
      expect(posts).toEqual([
        { __typename: 'Post', id: '1', title: 'Post 1' },
        { __typename: 'Post', id: '2', title: 'Post 2' },
        { __typename: 'Post', id: '3', title: 'Post 3' },
      ]);

      // Verify readQuery consistency
      const readResult = cache.readQuery(queryArtifact, { userId: '1' });
      expect(readResult.data).toEqual({
        user: {
          __typename: 'User',
          id: '1',
          name: 'Alice',
          posts: [
            { __typename: 'Post', id: '1', title: 'Post 1' },
            { __typename: 'Post', id: '2', title: 'Post 2' },
            { __typename: 'Post', id: '3', title: 'Post 3' },
          ],
        },
      });

      unsubscribe();
    });

    it('should not produce duplicate entries when mutation causes both scalar and structural changes on the same subscription', () => {
      const cache = new Cache(schema);

      const postSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'title', type: 'String' },
      ];

      // Query: user(id) { name, posts { id, title } }
      const queryArtifact = createArtifact('query', 'GetUserPosts', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          args: { id: { kind: 'variable', name: 'userId' } },
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
            {
              kind: 'Field',
              name: 'posts',
              type: 'Post',
              array: true,
              selections: postSelections,
            },
          ],
        },
      ]);

      cache.writeQuery(
        queryArtifact,
        { userId: '1' },
        {
          user: {
            __typename: 'User',
            id: '1',
            name: 'Alice',
            posts: [
              { __typename: 'Post', id: '1', title: 'Post 1' },
              { __typename: 'Post', id: '2', title: 'Post 2' },
            ],
          },
        },
      );

      const allNotifications: Patch[][] = [];
      const { data: initialData, unsubscribe } = cache.subscribeQuery(
        queryArtifact,
        { userId: '1' },
        (notification) => {
          if (notification.type === 'patch') {
            allNotifications.push(notification.patches);
          }
        },
      );

      // Mutation: creates Post 3, updates existing Post 1's title (scalar change),
      // AND returns updated posts array (structural change).
      // This causes BOTH scalar and structural changes for the same subscription.
      const mutationArtifact = createArtifact('mutation', 'CreatePost', [
        {
          kind: 'Field',
          name: 'createPost',
          type: 'Post',
          selections: [
            ...postSelections,
            {
              kind: 'Field',
              name: 'container',
              type: 'User',
              selections: [
                {
                  kind: 'InlineFragment',
                  on: 'User',
                  selections: [
                    { kind: 'Field', name: '__typename', type: 'String' },
                    { kind: 'Field', name: 'id', type: 'ID' },
                    { kind: 'Field', name: 'name', type: 'String' },
                    {
                      kind: 'Field',
                      name: 'posts',
                      type: 'Post',
                      array: true,
                      selections: postSelections,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]);

      cache.writeQuery(
        mutationArtifact,
        {},
        {
          createPost: {
            __typename: 'Post',
            id: '3',
            title: 'Post 3',
            container: {
              __typename: 'User',
              id: '1',
              name: 'Alice',
              posts: [
                { __typename: 'Post', id: '1', title: 'Updated Post 1' }, // scalar change
                { __typename: 'Post', id: '2', title: 'Post 2' },
                { __typename: 'Post', id: '3', title: 'Post 3' }, // structural change (new)
              ],
            },
          },
        },
      );

      // Collect ALL patches from ALL notifications
      const allPatches = allNotifications.flat();
      expect(allPatches.length).toBeGreaterThan(0);

      // Apply all patches to initial data
      const data = structuredClone(initialData);
      for (const patch of allPatches) {
        if (patch.type === 'set') {
          let target = data as Record<string | number, unknown>;
          for (let i = 0; i < patch.path.length - 1; i++) {
            target = target[patch.path[i]!] as Record<string | number, unknown>;
          }
          target[patch.path.at(-1)!] = patch.value;
        } else if (patch.type === 'splice') {
          let target = data as Record<string | number, unknown>;
          for (const segment of patch.path) {
            target = target[segment] as Record<string | number, unknown>;
          }
          (target as unknown as unknown[]).splice(patch.index, patch.deleteCount, ...patch.items);
        } else if (patch.type === 'swap') {
          let target = data as Record<string | number, unknown>;
          for (const segment of patch.path) {
            target = target[segment] as Record<string | number, unknown>;
          }
          const arr = target as unknown as unknown[];
          [arr[patch.i], arr[patch.j]] = [arr[patch.j], arr[patch.i]];
        }
      }

      const posts = (data as { user: { posts: { id: string; title: string }[] } }).user.posts;
      const postIds = posts.map((p) => p.id);

      // No duplicate IDs
      expect(postIds).toEqual([...new Set(postIds)]);

      // Correct final state with both scalar and structural changes applied
      expect(posts).toEqual([
        { __typename: 'Post', id: '1', title: 'Updated Post 1' },
        { __typename: 'Post', id: '2', title: 'Post 2' },
        { __typename: 'Post', id: '3', title: 'Post 3' },
      ]);

      unsubscribe();
    });

    it('should produce correct independent patches when two query subscriptions track the same entity array', () => {
      const cache = new Cache(schema);

      const postSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'title', type: 'String' },
      ];

      const userWithPostsSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
        {
          kind: 'Field' as const,
          name: 'posts',
          type: 'Post',
          array: true,
          selections: postSelections,
        },
      ];

      // Query A: user(id) { posts { ... } } — like FolderChildren query
      const queryA = createArtifact('query', 'GetUserPostsA', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          args: { id: { kind: 'variable', name: 'userId' } },
          selections: userWithPostsSelections,
        },
      ]);

      // Query B: author(id) { posts { ... } } — another query tracking same entity's posts
      const queryB = createArtifact('query', 'GetUserPostsB', [
        {
          kind: 'Field',
          name: 'author',
          type: 'User',
          args: { id: { kind: 'variable', name: 'authorId' } },
          selections: userWithPostsSelections,
        },
      ]);

      // Write initial data for both queries (same User:1)
      cache.writeQuery(
        queryA,
        { userId: '1' },
        {
          user: {
            __typename: 'User',
            id: '1',
            name: 'Alice',
            posts: [
              { __typename: 'Post', id: '1', title: 'Post 1' },
              { __typename: 'Post', id: '2', title: 'Post 2' },
            ],
          },
        },
      );
      cache.writeQuery(
        queryB,
        { authorId: '1' },
        {
          author: {
            __typename: 'User',
            id: '1',
            name: 'Alice',
            posts: [
              { __typename: 'Post', id: '1', title: 'Post 1' },
              { __typename: 'Post', id: '2', title: 'Post 2' },
            ],
          },
        },
      );

      // Subscribe to both
      const patchesA: Patch[] = [];
      const resultA = cache.subscribeQuery(queryA, { userId: '1' }, (n) => {
        if (n.type === 'patch') patchesA.push(...n.patches);
      });

      const patchesB: Patch[] = [];
      const resultB = cache.subscribeQuery(queryB, { authorId: '1' }, (n) => {
        if (n.type === 'patch') patchesB.push(...n.patches);
      });

      // Mutation creates Post 3, returns updated User:1.posts via InlineFragment (union)
      const mutationArtifact = createArtifact('mutation', 'CreatePost', [
        {
          kind: 'Field',
          name: 'createPost',
          type: 'Post',
          selections: [
            ...postSelections,
            {
              kind: 'Field',
              name: 'container',
              type: 'User',
              selections: [
                {
                  kind: 'InlineFragment',
                  on: 'User',
                  selections: userWithPostsSelections,
                },
              ],
            },
          ],
        },
      ]);

      cache.writeQuery(
        mutationArtifact,
        {},
        {
          createPost: {
            __typename: 'Post',
            id: '3',
            title: 'Post 3',
            container: {
              __typename: 'User',
              id: '1',
              name: 'Alice',
              posts: [
                { __typename: 'Post', id: '1', title: 'Post 1' },
                { __typename: 'Post', id: '2', title: 'Post 2' },
                { __typename: 'Post', id: '3', title: 'Post 3' },
              ],
            },
          },
        },
      );

      // Both subscriptions should receive patches
      expect(patchesA.length).toBeGreaterThan(0);
      expect(patchesB.length).toBeGreaterThan(0);

      // Verify each subscription's patches produce correct results independently
      const dataA = structuredClone(resultA.data);
      applyPatchesMutable(dataA, patchesA);
      const postsA = (dataA as { user: { posts: { id: string }[] } }).user.posts;
      expect(postsA.map((p) => p.id)).toEqual(['1', '2', '3']);

      const dataB = structuredClone(resultB.data);
      applyPatchesMutable(dataB, patchesB);
      const postsB = (dataB as { author: { posts: { id: string }[] } }).author.posts;
      expect(postsB.map((p) => p.id)).toEqual(['1', '2', '3']);

      // No duplicates in either
      expect(postsA.map((p) => p.id)).toEqual([...new Set(postsA.map((p) => p.id))]);
      expect(postsB.map((p) => p.id)).toEqual([...new Set(postsB.map((p) => p.id))]);

      resultA.unsubscribe();
      resultB.unsubscribe();
    });
  });

  describe('embedded object partial update', () => {
    const fullArtifact = createArtifact('query', 'GetUserUsage', [
      {
        kind: 'Field',
        name: 'user',
        type: 'User',
        selections: [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          {
            kind: 'Field',
            name: 'usage',
            type: 'Usage',
            selections: [
              { kind: 'Field', name: 'current', type: 'Int' },
              { kind: 'Field', name: 'limit', type: 'Int' },
            ],
          },
        ],
      },
    ]);

    const partialArtifact = createArtifact('mutation', 'UpdateUsage', [
      {
        kind: 'Field',
        name: 'user',
        type: 'User',
        selections: [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          {
            kind: 'Field',
            name: 'usage',
            type: 'Usage',
            selections: [{ kind: 'Field', name: 'current', type: 'Int' }],
          },
        ],
      },
    ]);

    it('subscriber should retain all embedded object fields after partial update', () => {
      const cache = new Cache(schema);

      cache.writeQuery(fullArtifact, {}, { user: { __typename: 'User', id: '1', usage: { current: 50, limit: 100 } } });

      const listener = vi.fn();
      cache.subscribeQuery(fullArtifact, {}, listener);

      cache.writeQuery(partialArtifact, {}, { user: { __typename: 'User', id: '1', usage: { current: 75 } } });

      expect(listener).toHaveBeenCalled();
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        const data = { user: { __typename: 'User', id: '1', usage: { current: 50, limit: 100 } } };
        applyPatchesMutable(data, notification.patches);
        expect(data.user.usage).toEqual({ current: 75, limit: 100 });
      }
    });

    it('subscriber cached data should preserve unaffected embedded fields', () => {
      const cache = new Cache(schema);

      cache.writeQuery(fullArtifact, {}, { user: { __typename: 'User', id: '1', usage: { current: 50, limit: 100 } } });

      const listener = vi.fn();
      const sub = cache.subscribeQuery(fullArtifact, {}, listener);

      cache.writeQuery(partialArtifact, {}, { user: { __typename: 'User', id: '1', usage: { current: 75 } } });

      const result = cache.readQuery(fullArtifact, {});
      const user = (result.data as Record<string, unknown>).user as Record<string, unknown>;
      const usage = user.usage as Record<string, number>;
      expect(usage.limit).toBe(100);
      expect(usage.current).toBe(75);

      sub.unsubscribe();
    });

    it('embedded object array change should not expose storage keys in patch value', () => {
      const cache = new Cache(schema);

      const artifact = createArtifact('query', 'GetUserChanges', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'changes',
              type: 'Change',
              array: true,
              selections: [{ kind: 'Field', name: 'additions', type: 'Int' }],
            },
          ],
        },
      ]);

      cache.writeQuery(
        artifact,
        {},
        {
          user: { __typename: 'User', id: '1', changes: [{ additions: 10 }] },
        },
      );

      const listener = vi.fn();
      cache.subscribeQuery(artifact, {}, listener);

      cache.writeQuery(
        artifact,
        {},
        {
          user: { __typename: 'User', id: '1', changes: [{ additions: 20 }] },
        },
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        const data = { user: { __typename: 'User', id: '1', changes: [{ additions: 10 }] } };
        applyPatchesMutable(data, notification.patches);
        expect(data.user.changes).toEqual([{ additions: 20 }]);
      }
    });

    it('object scalar (no selections) should be replaced atomically', () => {
      const cache = new Cache(schema);

      const artifactWithMeta = createArtifact('query', 'GetUserMeta', [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'metadata', type: 'JSON' },
          ],
        },
      ]);

      cache.writeQuery(
        artifactWithMeta,
        {},
        { user: { __typename: 'User', id: '1', metadata: { theme: 'dark', lang: 'en' } } },
      );

      const listener = vi.fn();
      cache.subscribeQuery(artifactWithMeta, {}, listener);

      cache.writeQuery(artifactWithMeta, {}, { user: { __typename: 'User', id: '1', metadata: { theme: 'light' } } });

      expect(listener).toHaveBeenCalled();
      const notification = listener.mock.calls[0]![0] as CacheNotification;
      expect(notification.type).toBe('patch');
      if (notification.type === 'patch') {
        const data = { user: { __typename: 'User', id: '1', metadata: { theme: 'dark', lang: 'en' } } };
        applyPatchesMutable(data, notification.patches);
        // Object scalar should be fully replaced, NOT merged
        expect(data.user.metadata).toEqual({ theme: 'light' });
      }
    });
  });

  describe('root-level embedded object across different queries', () => {
    const queryWithBothFields = createArtifact('query', 'GetSessionFull', [
      {
        kind: 'Field',
        name: 'session',
        type: 'Session',
        selections: [
          {
            kind: 'Field',
            name: 'owner',
            type: 'User',
            selections: [
              { kind: 'Field', name: '__typename', type: 'String' },
              { kind: 'Field', name: 'id', type: 'ID' },
              { kind: 'Field', name: 'name', type: 'String' },
            ],
          },
          {
            kind: 'Field',
            name: 'viewer',
            type: 'User',
            selections: [
              { kind: 'Field', name: '__typename', type: 'String' },
              { kind: 'Field', name: 'id', type: 'ID' },
              { kind: 'Field', name: 'name', type: 'String' },
            ],
          },
        ],
      },
    ]);

    const queryWithOneField = createArtifact('query', 'GetSessionOwner', [
      {
        kind: 'Field',
        name: 'session',
        type: 'Session',
        selections: [
          {
            kind: 'Field',
            name: 'owner',
            type: 'User',
            selections: [
              { kind: 'Field', name: '__typename', type: 'String' },
              { kind: 'Field', name: 'id', type: 'ID' },
              { kind: 'Field', name: 'name', type: 'String' },
            ],
          },
        ],
      },
    ]);

    it('should not drop fields when another query writes a subset of the embedded object', () => {
      const cache = new Cache(schema);

      cache.writeQuery(
        queryWithBothFields,
        {},
        {
          session: {
            owner: { __typename: 'User', id: '1', name: 'Alice' },
            viewer: { __typename: 'User', id: '2', name: 'Bob' },
          },
        },
      );

      cache.writeQuery(
        queryWithOneField,
        {},
        {
          session: {
            owner: { __typename: 'User', id: '1', name: 'Alice' },
          },
        },
      );

      const result = cache.readQuery(queryWithBothFields, {});
      const session = (result.data as Record<string, unknown>).session as Record<string, unknown>;
      expect(session.viewer).toEqual({ __typename: 'User', id: '2', name: 'Bob' });
    });

    it('subscriber patch should not null-out fields missing from partial query write', () => {
      const cache = new Cache(schema);

      cache.writeQuery(
        queryWithBothFields,
        {},
        {
          session: {
            owner: { __typename: 'User', id: '1', name: 'Alice' },
            viewer: { __typename: 'User', id: '2', name: 'Bob' },
          },
        },
      );

      const listener = vi.fn();
      const sub = cache.subscribeQuery(queryWithBothFields, {}, listener);

      cache.writeQuery(
        queryWithOneField,
        {},
        {
          session: {
            owner: { __typename: 'User', id: '1', name: 'Alice' },
          },
        },
      );

      if (listener.mock.calls.length > 0) {
        const notification = listener.mock.calls[0]![0] as CacheNotification;
        if (notification.type === 'patch') {
          const data = {
            session: {
              owner: { __typename: 'User', id: '1', name: 'Alice' },
              viewer: { __typename: 'User', id: '2', name: 'Bob' },
            },
          };
          applyPatchesMutable(data, notification.patches);
          expect(data.session.viewer).not.toBeNull();
          expect(data.session.viewer.name).toBe('Bob');
        }
      }

      sub.unsubscribe();
    });
  });

  describe('patches for objects without a key', () => {
    const field = (name: string, selections?: Selection[], extra?: Partial<FieldSelection>): Selection => ({
      kind: 'Field',
      name,
      type: 'String',
      ...(selections && { selections }),
      ...extra,
    });
    const spread = (name: string, selections: Selection[]): Selection => ({ kind: 'FragmentSpread', name, selections });

    const inline = (selections: Selection[]): Selection => ({ kind: 'InlineFragment', selections });

    const colorSpread = spread('Color', [field('color')]);

    const themes: Record<string, Selection[]> = {
      'one fragment': [colorSpread],
      'several fragments': [colorSpread, spread('Size', [field('size')])],
      'a fragment next to fields': [field('__typename'), field('size'), field('meta'), colorSpread],
      'a fragment in a fragment': [spread('Outer', [colorSpread, field('size')])],
      'a fragment in an inline fragment': [
        field('__typename'),
        { kind: 'InlineFragment', on: 'Theme', selections: [colorSpread, field('size')] },
      ],
      'a fragment on a nested object': [colorSpread, field('accent', [colorSpread, field('size')])],
      'a fragment on a nested list': [field('size'), field('shades', [colorSpread])],
      'a fragment on an entity inside': [
        colorSpread,
        field('owner', [field('__typename'), field('id'), spread('Owner', [field('name')])]),
      ],
      'no fragment': [field('color'), field('meta')],
    };

    const user = (selections: Selection[]): Selection[] => [
      field('user', [field('__typename'), field('id'), ...selections]),
    ];
    const userData = (data: Record<string, unknown>) => ({ user: { __typename: 'User', id: '1', ...data } });

    const places: Record<string, [(theme: Selection[]) => Selection[], (theme: unknown) => Record<string, unknown>]> = {
      'the root': [(theme) => [field('theme', theme)], (theme) => ({ theme })],
      'an entity': [(theme) => user([field('theme', theme)]), (theme) => userData({ theme })],
      'an aliased field': [
        (theme) => user([field('theme', theme, { alias: 'look' })]),
        (theme) => userData({ look: theme }),
      ],
      'a list below the root': [
        (theme) => [field('themes', theme, { array: true })],
        (theme) => ({ themes: [theme, null, theme] }),
      ],
      'a list below an entity': [
        (theme) => user([field('themes', theme, { array: true })]),
        (theme) => userData({ themes: [theme, theme] }),
      ],
      'a list of lists': [
        (theme) => user([field('grid', theme, { array: true })]),
        (theme) => userData({ grid: [[theme], [theme, null]] }),
      ],
      'another object without a key': [
        (theme) => user([field('settings', [field('theme', theme)])]),
        (theme) => userData({ settings: { theme } }),
      ],
      'two aliases of a field': [
        (theme) =>
          user([field('theme', theme, { alias: 'first' }), field('theme', [field('size')], { alias: 'second' })]),
        (theme) => userData({ first: theme, second: theme }),
      ],
      'a field that an inline fragment selects again': [
        (theme) => user([field('theme', [field('size')]), inline([field('theme', theme)])]),
        (theme) => userData({ theme }),
      ],
      'an inline fragment that selects a field again': [
        (theme) => [inline([field('theme', theme)]), field('theme', [field('size')])],
        (theme) => ({ theme }),
      ],
      'a fragment that selects a field again': [
        (theme) =>
          user([field('settings', [spread('Look', [field('theme', theme)]), field('theme', [field('size')])])]),
        (theme) => userData({ settings: { theme } }),
      ],
      'a list that is selected twice': [
        (theme) => user([field('themes', theme, { array: true }), field('themes', [field('size')], { array: true })]),
        (theme) => userData({ themes: [theme, theme] }),
      ],
    };

    const theme = (color: string, size: number, ownerId: string) => ({
      __typename: 'Theme',
      color,
      size,
      meta: { source: color },
      accent: { color: `${color} accent`, size },
      shades: [{ color: `light ${color}` }, { color: `dark ${color}` }],
      owner: { __typename: 'User', id: ownerId, name: `Owner ${ownerId}` },
    });
    const red = theme('red', 1, '8');
    const blue = theme('blue', 2, '9');

    const observe = (cache: Cache, artifact: Artifact<'query'>) => {
      const initial = cache.subscribeQuery(artifact, {}, (notification) => {
        if (notification.type === 'patch') {
          observed.patchCount += notification.patches.length;
          observed.data = applyPatchesImmutable(observed.data, notification.patches);
        }
      });
      const observed: { data: unknown; patchCount: number } = { data: initial.data, patchCount: 0 };
      return observed;
    };

    const cases = Object.entries(places).flatMap(([place, [select, data]]) =>
      Object.entries(themes).map(([name, selections]) => ({ name, place, selections: select(selections), data })),
    );

    describe.each(cases)('$name, in $place', ({ selections, data }) => {
      const query = createArtifact('query', 'GetTheme', selections);
      const mutation = createArtifact('mutation', 'SetTheme', selections);

      it.each([
        ['changes', red, blue],
        ['appears', null, blue],
        ['disappears', red, null],
      ])('gives the same data as reading the query again when the object %s', (_, before, after) => {
        const cache = new Cache(schema);
        cache.writeQuery(query, {}, data(before));
        const observed = observe(cache, query);

        cache.writeQuery(mutation, {}, data(after));

        expect(observed.patchCount).toBeGreaterThan(0);
        expect(observed.data).toEqual(cache.readQuery(query, {}).data);
      });

      it('gives the same data as reading the query again when an optimistic layer comes and goes', () => {
        // The rollback puts back the record from `hydrate`, which is not marked as normalized.
        const server = new Cache(schema);
        server.writeQuery(query, {}, data(red));
        const cache = new Cache(schema);
        cache.hydrate(server.extract());
        const observed = observe(cache, query);

        // A layer that only sets `null` replaces the record and leaves it as it is.
        cache.writeOptimistic('layer', mutation, {}, data(null));
        expect(observed.data).toEqual(cache.readQuery(query, {}).data);
        const patchCount = observed.patchCount;
        expect(patchCount).toBeGreaterThan(0);

        cache.removeOptimistic('layer');
        expect(observed.patchCount).toBeGreaterThan(patchCount);
        expect(observed.data).toEqual(cache.readQuery(query, {}).data);
      });
    });

    it('gives a fragment on an entity the same data as reading it again', () => {
      const selections = [field('theme', themes['a fragment next to fields'])];
      const query = createArtifact('query', 'GetUser', user([spread('UserTheme', selections)]));
      const fragment = createArtifact('fragment', 'UserTheme', selections);
      const cache = new Cache(schema);
      cache.writeQuery(query, {}, userData({ theme: red }));

      const ref = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
      const patches: Patch[] = [];
      const { data } = cache.subscribeFragment(fragment, ref, (notification) => {
        if (notification.type === 'patch') patches.push(...notification.patches);
      });

      cache.writeQuery(query, {}, userData({ theme: blue }));

      const value = { __typename: 'Theme', size: 2, meta: { source: 'blue' }, color: 'blue' };
      expect(patches).toEqual([{ type: 'set', path: ['theme'], value }]);
      expect(applyPatchesImmutable(data, patches)).toEqual(cache.readFragment(fragment, ref).data);
    });
  });

  describe('list patches', () => {
    const field = (name: string, selections?: Selection[], type = 'String'): Selection => ({
      kind: 'Field',
      name,
      type,
      ...(selections && { selections }),
    });
    const entity = (name: string, type: string, ...selections: Selection[]) =>
      field(name, [field('__typename'), field('id'), ...selections], type);
    const post = (id: string, data?: object) => ({ __typename: 'Post', id, ...data });
    const posts = createArtifact('query', 'GetPosts', [entity('posts', 'Post', field('title'))]);

    const observe = (cache: Cache, artifact: Artifact<'query'>) => {
      const patches: Patch[] = [];
      const { data } = cache.subscribeQuery(artifact, {}, (notification) => {
        if (notification.type !== 'patch') return;
        patches.push(...notification.patches);
        observed.data = applyPatchesImmutable(observed.data, notification.patches);
      });
      const observed: { data: unknown; patches: Patch[] } = { data, patches };
      return observed;
    };

    it('replaces the list of another entity', () => {
      const cache = new Cache(schema);
      const query = createArtifact('query', 'GetViewer', [
        entity('viewer', 'User', field('name'), entity('posts', 'Post', field('title'))),
      ]);
      const viewer = (id: string, ...ids: string[]) => ({
        viewer: { __typename: 'User', id, name: id, posts: ids.map((postId) => post(postId, { title: postId })) },
      });
      cache.writeQuery(query, {}, viewer('1', '1', '2'));
      const observed = observe(cache, query);

      cache.writeQuery(query, {}, viewer('2', '3'));

      expect(observed.data).toEqual(viewer('2', '3'));
    });

    it.each([
      ['its refetch adds another item', posts, ['1', '2', '3']],
      [
        'the missing field arrives with another list',
        createArtifact('query', 'GetTitles', posts.selections),
        ['3', '2'],
      ],
    ])('replaces a list with an incomplete item when %s', (_, artifact, ids) => {
      const cache = new Cache(schema);
      cache.writeQuery(posts, {}, { posts: [post('1', { title: '1' })] });
      const observed = observe(cache, posts);
      cache.writeQuery(
        createArtifact('mutation', 'AddPost', [entity('posts', 'Post')]),
        {},
        { posts: [post('1'), post('2')] },
      );
      expect(observed.patches).toEqual([]);

      const data = { posts: ids.map((id) => post(id, { title: id })) };
      cache.writeQuery(artifact, {}, data);

      expect(observed.data).toEqual(data);
    });

    it('replaces a list that changes again while its query waits', () => {
      const cache = new Cache(schema);
      cache.writeQuery(posts, {}, { posts: [post('1', { title: '1' }), post('2', { title: '2' })] });
      const observed = observe(cache, posts);
      const setPosts = createArtifact('mutation', 'SetPosts', [entity('posts', 'Post')]);
      cache.writeQuery(setPosts, {}, { posts: [post('9')] });

      cache.writeQuery(setPosts, {}, { posts: [post('2')] });

      expect(observed.data).toEqual({ posts: [post('2', { title: '2' })] });
    });

    describe('lists with items that are not entities', () => {
      const user = (id: string, name = `Name ${id}`) => ({ __typename: 'User', id, name });
      const note = (text: string) => ({ __typename: 'Note', text });
      const items = createArtifact('query', 'GetItems', [
        field(
          'items',
          [
            field('__typename'),
            { kind: 'InlineFragment', on: 'User', selections: [field('id'), field('name')] },
            { kind: 'InlineFragment', on: 'Note', selections: [field('text')] },
          ],
          'Item',
        ),
      ]);

      it.each<[string, unknown[], unknown[]]>([
        ['an object without a key next to an entity', [user('1'), note('a')], [user('1'), note('b')]],
        ['an object without a key before an entity', [note('a'), user('1')], [note('b'), user('1')]],
        ['a new object without a key', [user('1')], [user('1'), note('a')]],
        ['a removed object without a key', [user('1'), note('a'), note('b')], [user('1'), note('b')]],
        ['objects without a key that become an entity', [note('a'), note('b')], [user('1'), note('b')]],
        ['the order', [user('1'), note('a'), user('2')], [user('2'), note('b'), user('1')]],
        ['another entity in a list of lists', [[user('1')]], [[user('2')]]],
        ['a new entity in a list of lists', [[user('1')], [user('2')]], [[user('1')], [user('2'), user('3')]]],
        ['a removed null', [null, user('1')], [user('1')]],
        ['a new null', [user('1'), user('2')], [user('1'), null, user('2')]],
        ['a null that becomes an entity', [null, user('1')], [user('2'), user('1')]],
      ])('shows %s', (_, before, after) => {
        const cache = new Cache(schema);
        cache.writeQuery(items, {}, { items: before });
        const observed = observe(cache, items);

        cache.writeQuery(items, {}, { items: after });
        expect(observed.data).toEqual({ items: after });

        const rename = createArtifact('mutation', 'Rename', [entity('user', 'User', field('name'))]);
        for (const id of ['1', '2', '3']) cache.writeQuery(rename, {}, { user: user(id, 'Renamed') });
        expect(observed.data).toEqual(cache.readQuery(items, {}).data);
      });
    });

    it.each([
      ['the new list', ['1'], ['1', '1', '4', '1']],
      ['the old list', ['4', '4', '1'], ['1', '4']],
      ['both lists', ['1', '1'], ['2', '1', '2']],
    ])('shows an entity that is repeated in %s', (_, before, after) => {
      const cache = new Cache(schema);
      const list = (ids: string[]) => ({ posts: ids.map((id) => post(id, { title: id })) });
      cache.writeQuery(posts, {}, list(before));
      const observed = observe(cache, posts);

      cache.writeQuery(posts, {}, list(after));

      expect(observed.data).toEqual(list(after));
    });

    it('sends only the new item of a list that the query shows', () => {
      const cache = new Cache(schema);
      cache.writeQuery(posts, {}, { posts: [post('1', { title: '1' })] });
      const observed = observe(cache, posts);

      cache.writeQuery(posts, {}, { posts: [post('1', { title: '1' }), post('2', { title: '2' })] });

      expect(observed.patches).toEqual([
        { type: 'splice', path: ['posts'], index: 1, deleteCount: 0, items: [post('2', { title: '2' })] },
      ]);
    });
  });

  describe('several changes to an object without a key', () => {
    const field = (
      name: string,
      selections?: Selection[],
      type = 'String',
      extra?: Partial<FieldSelection>,
    ): Selection => ({
      kind: 'Field',
      name,
      type,
      ...(selections && { selections }),
      ...extra,
    });
    const spread = (name: string, selections: Selection[]): Selection => ({ kind: 'FragmentSpread', name, selections });
    const inline = (selections: Selection[], on?: string): Selection => ({
      kind: 'InlineFragment',
      selections,
      ...(on && { on }),
    });
    const user = (name: string, ...selections: Selection[]) =>
      field(name, [field('__typename'), field('id'), ...selections], 'User');
    const userData = (id: string, data: Record<string, unknown> = {}) => ({ __typename: 'User', id, ...data });

    const places: Record<string, (theme: Selection[]) => Selection[]> = {
      'the root': (theme) => [field('theme', theme)],
      'an entity': (theme) => [user('user', field('theme', theme))],
      'a fragment on an entity': (theme) => [user('user', spread('UserTheme', [field('theme', theme)]))],
      'a list': (theme) => [field('themes', theme)],
      'two selections': (theme) => [user('user', field('theme', [field('size')]), inline([field('theme', theme)]))],
    };

    const themes: Record<string, Selection[]> = {
      scalars: [field('color'), field('size')],
      'an entity': [field('color'), user('owner', field('name'))],
      'an entity with a fragment': [user('owner', spread('Owner', [field('name')]))],
      'an entity with an object': [user('owner', field('name'), field('theme', [field('color')]))],
      'a list of entities': [user('members', field('name'))],
      'an entity in a nested object': [field('details', [field('color'), user('owner', field('name'))])],
      'an entity in several types': [
        field('__typename'),
        inline([field('color'), user('owner', field('name'))], 'Light'),
        inline([field('size'), user('owner', field('name'))], 'Dark'),
      ],
    };

    const everything = [
      field('__typename'),
      field('color'),
      field('size'),
      user('owner', field('name'), field('theme', [field('color')])),
      user('members', field('name')),
      field('details', [field('color'), user('owner', field('name'))]),
    ];
    const theme = (__typename: string, n: number, id: string) => ({
      __typename,
      color: `color ${n}`,
      size: n,
      owner: userData(id, { name: `Name ${n}`, theme: { color: `owner color ${n}` } }),
      members: [userData(id, { name: `Name ${n}` }), userData('7', { name: 'Member' })],
      details: { color: `details ${n}`, owner: userData(id, { name: `Name ${n}` }) },
    });

    const setTheme =
      (selections: Selection[], data: unknown) =>
      (cache: Cache): void => {
        const artifact = createArtifact('mutation', 'SetTheme', [
          user('user', field('theme', selections)),
          field('theme', selections),
          field('themes', selections),
        ]);
        cache.writeQuery(
          artifact,
          {},
          { user: userData('1', { theme: data }), theme: data, themes: data === null ? null : [data, data] },
        );
      };
    const setUser =
      (id: string, name: string) =>
      (cache: Cache): void => {
        const artifact = createArtifact('mutation', 'SetUser', [
          user('setUser', field('name'), field('theme', [field('color')])),
        ]);
        cache.writeQuery(artifact, {}, { setUser: userData(id, { name, theme: { color: name } }) });
      };

    const setLight = setTheme(everything, theme('Light', 1, '8'));
    const steps: Record<string, (cache: Cache) => void> = {
      light: setLight,
      dark: setTheme(everything, theme('Dark', 2, '9')),
      none: setTheme(everything, null),
      'only a color': setTheme([field('color')], { color: 'only' }),
      'a type and an owner without a name': setTheme([field('__typename'), field('size'), user('owner')], {
        __typename: 'Dark',
        size: 3,
        owner: userData('6'),
      }),
      'no owner': setTheme([user('owner'), user('members')], { owner: null, members: [] }),
      'user 8': setUser('8', 'New 8'),
      'user 9': setUser('9', 'New 9'),
      'user 6': setUser('6', 'New 6'),
    };

    // Applies the patches like the packages for the frameworks do: some copy the data, others change it in place.
    const observe = (cache: Cache, artifact: Artifact<'query'>) => {
      const { data } = cache.subscribeQuery(artifact, {}, (notification) => {
        if (notification.type !== 'patch') return;
        const patches = structuredClone(notification.patches);
        observed.copied = applyPatchesImmutable(observed.copied, notification.patches);
        const root = applyPatchesMutable(observed.changed, patches);
        if (root !== undefined) observed.changed = root;
      });
      const observed: { copied: unknown; changed: unknown } = { copied: data, changed: structuredClone(data) };
      return observed;
    };

    const cases = Object.entries(places).flatMap(([place, select]) =>
      Object.entries(themes).map(([name, selections]) => ({ name, place, selections: select(selections) })),
    );

    it.each(cases)('keeps $name in $place equal to reading the query again', ({ selections }) => {
      const query = createArtifact('query', 'GetTheme', selections);
      const names = Object.keys(steps);
      const failures: string[] = [];

      for (const sequence of names.flatMap((a) => names.flatMap((b) => names.map((c) => [a, b, c])))) {
        const cache = new Cache(schema);
        setUser('1', 'Alice')(cache);
        setLight(cache);
        const observed = observe(cache, query);

        for (const [n, name] of sequence.entries()) {
          steps[name]!(cache);
          const { data } = cache.readQuery(query, {});
          // A query that is incomplete keeps its previous data.
          if (
            !isEqual(observed.changed, observed.copied) ||
            observed.copied === null ||
            (data !== null && !isEqual(observed.copied, data))
          ) {
            failures.push(sequence.slice(0, n + 1).join(', '));
            break;
          }
        }
      }

      expect([...new Set(failures)]).toEqual([]);
    });

    const colorSpread = spread('Color', [field('color')]);
    const colorAndSize = createArtifact('query', 'GetTheme', [field('theme', themes.scalars)]);
    const themeWithOwner = createArtifact('query', 'GetTheme', [field('theme', themes['an entity'])]);

    it('waits for the missing fields of an object that was null', () => {
      const cache = new Cache(schema);
      cache.writeQuery(colorAndSize, {}, { theme: null });
      const listener = vi.fn();
      cache.subscribeQuery(colorAndSize, {}, listener);

      setTheme([field('color')], { color: 'blue' })(cache);
      expect(listener).not.toHaveBeenCalled();

      setTheme([field('size')], { size: 2 })(cache);
      expect(listener.mock.calls).toEqual([
        [{ type: 'patch', patches: [{ type: 'set', path: ['theme'], value: { color: 'blue', size: 2 } }] }],
      ]);
    });

    it('sends the first data when the missing fields of an object arrive', () => {
      const cache = new Cache(schema);
      setTheme([field('color')], { color: 'blue' })(cache);
      const listener = vi.fn();
      expect(cache.subscribeQuery(colorAndSize, {}, listener).data).toBeNull();

      setTheme([field('size')], { size: 2 })(cache);

      expect(listener.mock.calls).toEqual([
        [{ type: 'patch', patches: [{ type: 'set', path: [], value: { theme: { color: 'blue', size: 2 } } }] }],
      ]);
    });

    it('does not send changes of an entity that the query does not show yet', () => {
      const cache = new Cache(schema);
      const query = createArtifact('query', 'GetOwner', [user('owner', field('name'), field('email'))]);
      const owner = createArtifact('mutation', 'SetOwner', [user('owner', field('name'))]);
      cache.writeQuery(query, {}, { owner: null });
      const listener = vi.fn();
      cache.subscribeQuery(query, {}, listener);

      cache.writeQuery(owner, {}, { owner: userData('8', { name: 'Alice' }) });
      cache.writeQuery(owner, {}, { owner: userData('8', { name: 'Bob' }) });

      expect(listener).not.toHaveBeenCalled();
    });

    it.each([
      ['a field', field('theme', [colorSpread])],
      ['a list', field('themes', [colorSpread])],
      ['a fragment', spread('UserTheme', [field('theme', [colorSpread])])],
      ['an inline fragment', field('theme', [inline([field('color')])])],
    ])('waits for a missing field in an object of a new entity, in %s', (_, selection) => {
      const cache = new Cache(schema);
      const query = createArtifact('query', 'GetViewer', [user('viewer', selection)]);
      const viewer = (id: string, name: string) => {
        const selections = [field(name)];
        const artifact = createArtifact('mutation', 'SetViewer', [
          user('viewer', field('theme', selections), field('themes', selections)),
        ]);
        cache.writeQuery(artifact, {}, { viewer: userData(id, { theme: { [name]: id }, themes: [{ [name]: id }] }) });
      };
      viewer('8', 'color');
      const observed = observe(cache, query);
      const before = observed.copied;

      viewer('9', 'size');
      expect(observed.copied).toEqual(before);

      viewer('9', 'color');
      expect(observed.copied).not.toEqual(before);
      expect(observed.copied).toEqual(cache.readQuery(query, {}).data);
      expect(observed.changed).toEqual(observed.copied);
    });

    it('keeps sending changes of what a query shows while it waits', () => {
      const cache = new Cache(schema);
      const name = createArtifact('query', 'GetName', [user('owner', field('name'))]);
      const query = createArtifact('query', 'GetUsers', [
        user('viewer', field('name')),
        user('owner', field('name'), field('email')),
      ]);
      cache.writeQuery(query, {}, { viewer: userData('8', { name: 'Alice' }), owner: null });
      cache.subscribeQuery(name, {}, vi.fn());
      const listener = vi.fn();
      cache.subscribeQuery(query, {}, listener);

      cache.writeQuery(name, {}, { owner: userData('8', { name: 'Alice' }) });
      expect(listener).not.toHaveBeenCalled();

      cache.writeQuery(name, {}, { owner: userData('8', { name: 'Bob' }) });
      expect(listener.mock.calls).toEqual([
        [{ type: 'patch', patches: [{ type: 'set', path: ['viewer', 'name'], value: 'Bob' }] }],
      ]);
    });

    it.each([
      ['the query', field('theme', themes['an entity'])],
      ['a fragment of the query', spread('UserTheme', [field('theme', themes['an entity'])])],
    ])('marks a query stale when an entity that came into an object in %s is invalidated', (_, selection) => {
      const cache = new Cache(schema);
      setLight(cache);
      const query = createArtifact('query', 'GetUser', [user('user', selection)]);
      const { subId } = cache.subscribeQuery(query, {}, vi.fn());

      setTheme(everything, theme('Light', 2, '9'))(cache);
      cache.invalidate({ __typename: 'User', id: '9' });

      expect(cache.isStale(subId)).toBe(true);
    });

    it('sends one patch for a change that does not concern the entities inside', () => {
      const cache = new Cache(schema);
      setLight(cache);
      const listener = vi.fn();
      cache.subscribeQuery(themeWithOwner, {}, listener);

      cache.writeQuery(
        createArtifact('mutation', 'SetColor', [field('theme', [field('color')])]),
        {},
        { theme: { color: 'blue' } },
      );

      const value = { color: 'blue', owner: userData('8', { name: 'Name 1' }) };
      expect(listener.mock.calls).toEqual([[{ type: 'patch', patches: [{ type: 'set', path: ['theme'], value }] }]]);
    });

    it.each([
      [
        'two aliases',
        [
          field('theme', [field('color')], 'Theme', { alias: 'first' }),
          field('theme', [field('size')], 'Theme', { alias: 'second' }),
        ],
        { first: { color: 'blue' }, second: { size: 2 } },
      ],
      [
        'a fragment and a field',
        [spread('Header', [field('theme', [field('color')])]), field('theme', [field('size')])],
        { theme: { color: 'blue', size: 2 } },
      ],
    ])('notices the new part when %s write a known and a new part of an object', (_, selections, data) => {
      const cache = new Cache(schema);
      cache.writeQuery(colorAndSize, {}, { theme: null });
      const observed = observe(cache, colorAndSize);
      setTheme([field('color')], { color: 'blue' })(cache);

      cache.writeQuery(createArtifact('query', 'GetParts', selections), {}, data);

      expect(observed.copied).toEqual({ theme: { color: 'blue', size: 2 } });
    });

    it('sends a change of an entity whose place is removed by the same result', () => {
      const cache = new Cache(schema);
      const lines = field('cart', [field('lines', [field('quantity'), user('product', field('name'))])]);
      const query = createArtifact('query', 'GetCart', [lines]);
      const line = (id: string) => ({ quantity: 1, product: userData(id, { name: `Product ${id}` }) });
      cache.writeQuery(query, {}, { cart: { lines: [line('8'), line('9')] } });
      const observed = observe(cache, query);

      cache.writeQuery(
        createArtifact('mutation', 'RemoveLine', [lines, user('removed', field('name'))]),
        {},
        { cart: { lines: [line('8')] }, removed: userData('9', { name: 'New' }) },
      );

      expect(observed.copied).toEqual({ cart: { lines: [line('8')] } });
      expect(observed.changed).toEqual(observed.copied);
    });

    it('shows a complete change to an object while the query waits for something else', () => {
      const cache = new Cache(schema);
      const query = createArtifact('query', 'GetPage', [
        field('theme', themes['an entity']),
        user('viewer', field('name'), field('email')),
      ]);
      setLight(cache);
      cache.writeQuery(createArtifact('query', 'GetViewer', [user('viewer')]), {}, { viewer: null });
      const observed = observe(cache, query);
      cache.writeQuery(
        createArtifact('mutation', 'SetViewer', [user('viewer', field('name'))]),
        {},
        { viewer: userData('8', { name: 'Name 1' }) },
      );

      setTheme([field('color')], { color: 'blue' })(cache);

      expect(cache.readQuery(query, {}).data).toBeNull();
      expect(observed.copied).toEqual({
        theme: { color: 'blue', owner: userData('8', { name: 'Name 1' }) },
        viewer: null,
      });
    });

    it('replaces an entity that has other fragments in the new type of the object around it', () => {
      const cache = new Cache(schema);
      const owner = (fragment: string) => user('owner', spread(fragment, [field('name')]));
      const theme = field('theme', [
        field('__typename'),
        inline([owner('LightOwner')], 'Light'),
        inline([owner('DarkOwner')], 'Dark'),
      ]);
      const query = createArtifact('query', 'GetViewer', [user('viewer', theme)]);
      const viewer = (id: string, type: string) => ({
        viewer: userData(id, { theme: { __typename: type, owner: userData('8', { name: 'Name 1' }) } }),
      });
      cache.writeQuery(query, {}, viewer('1', 'Light'));
      const observed = observe(cache, query);
      cache.writeQuery(createArtifact('mutation', 'SetViewer', [user('viewer')]), {}, { viewer: userData('2') });

      cache.writeQuery(query, {}, viewer('2', 'Dark'));

      expect(observed.copied).toEqual(cache.readQuery(query, {}).data);
    });

    const badge = (...selections: Selection[]) => user('owner', field('badge', selections));

    it.each([
      [
        'each type selects',
        [
          inline([badge(field('label'), field('level'))], 'Light'),
          inline([badge(field('label')), field('contrast')], 'Dark'),
        ],
      ],
      [
        'is selected directly and in the previous type',
        [badge(field('label')), inline([badge(field('level'))], 'Light'), inline([field('contrast')], 'Dark')],
      ],
      [
        'is selected in the previous type and directly',
        [inline([badge(field('level'))], 'Light'), inline([field('contrast')], 'Dark'), badge(field('label'))],
      ],
    ])('keeps the fields of an object that %s while the type changes and the query waits', (_, selections) => {
      const cache = new Cache(schema);
      const query = createArtifact('query', 'GetTheme', [field('theme', [field('__typename'), ...selections])]);
      const light = {
        theme: { __typename: 'Light', owner: userData('8', { badge: { label: 'Old', level: 1 } }) },
      };
      cache.writeQuery(query, {}, light);
      // Two components with the same query, which share its selections.
      const observers = [observe(cache, query), observe(cache, query)];
      cache.writeQuery(
        createArtifact('mutation', 'SetTheme', [field('theme', [field('__typename')])]),
        {},
        { theme: { __typename: 'Dark' } },
      );

      cache.writeQuery(
        createArtifact('mutation', 'SetBadge', [user('user', field('badge', [field('label')]))]),
        {},
        { user: userData('8', { badge: { label: 'New' } }) },
      );

      expect(cache.readQuery(query, {}).data).toBeNull();
      for (const observed of observers) {
        expect(observed.copied).toEqual(light);
        expect(observed.changed).toEqual(light);
      }
    });

    it('shows a change to an object while the query waits for more of its fields in the new type', () => {
      const cache = new Cache(schema);
      const query = createArtifact('query', 'GetTheme', [
        field('theme', [
          field('__typename'),
          badge(field('label')),
          inline([badge(field('level')), field('contrast')], 'Dark'),
        ]),
      ]);
      const theme = (__typename: string, label: string) => ({
        theme: { __typename, owner: userData('8', { badge: { label } }) },
      });
      cache.writeQuery(query, {}, theme('Light', 'Old'));
      const observed = observe(cache, query);
      cache.writeQuery(
        createArtifact('mutation', 'SetTheme', [field('theme', [field('__typename')])]),
        {},
        { theme: { __typename: 'Dark' } },
      );

      cache.writeQuery(
        createArtifact('mutation', 'SetBadge', [user('user', field('badge', [field('label')]))]),
        {},
        { user: userData('8', { badge: { label: 'New' } }) },
      );

      expect(cache.readQuery(query, {}).data).toBeNull();
      expect(observed.copied).toEqual(theme('Light', 'New'));
    });

    it('tracks an entity that came into a list of lists', () => {
      const cache = new Cache(schema);
      const query = createArtifact('query', 'GetGrid', [user('grid', field('name'))]);
      cache.writeQuery(query, {}, { grid: [[]] });
      const observed = observe(cache, query);

      cache.writeQuery(query, {}, { grid: [[], [userData('8', { name: 'Alice' })]] });
      setUser('8', 'Bob')(cache);

      expect(observed.copied).toEqual({ grid: [[], [userData('8', { name: 'Bob' })]] });
    });
  });

  describe('changes made by a listener', () => {
    const user = (...names: string[]): Selection => ({
      kind: 'Field',
      name: 'user',
      type: 'User',
      selections: ['__typename', 'id', ...names].map((name) => ({ kind: 'Field', name, type: 'String' })),
    });
    const unread = createArtifact('query', 'GetUnread', [user('unread')]);
    const userData = (data: Record<string, unknown>) => ({ user: { __typename: 'User', id: '1', ...data } });
    const setUnread = (cache: Cache, count: number) => cache.writeQuery(unread, {}, userData({ unread: count }));

    const posts = createArtifact('query', 'GetPosts', [
      {
        kind: 'Field',
        name: 'posts',
        type: 'Post',
        selections: ['__typename', 'id'].map((name) => ({ kind: 'Field', name, type: 'String' })),
      },
    ]);
    const list = (...ids: string[]) => ({ posts: ids.map((id) => ({ __typename: 'Post', id })) });

    /** Keeps the data of a query as a client does: patches change it, and a stale notification reads it again. */
    const observe = (cache: Cache, artifact: Artifact<'query'>, onChange?: (data: unknown) => void) => {
      const { data, unsubscribe } = cache.subscribeQuery(artifact, {}, (notification) => {
        observed.data =
          notification.type === 'patch'
            ? applyPatchesImmutable(observed.data, notification.patches)
            : cache.readQuery(artifact, {}).data;
        observed.seen.push(observed.data);
        onChange?.(observed.data);
      });
      const observed: { data: unknown; seen: unknown[]; unsubscribe: () => void } = { data, seen: [], unsubscribe };
      return observed;
    };

    /** Calls `change` the first time that a query changes. */
    const onFirstChange = (cache: Cache, artifact: Artifact<'query'>, change: () => void) => {
      let changed = false;
      return observe(cache, artifact, () => {
        if (changed) return;
        changed = true;
        change();
      });
    };

    it('reach another query after the change that caused them', () => {
      const cache = new Cache(schema);
      setUnread(cache, 0);
      let duringWrite: unknown;
      const first = onFirstChange(cache, unread, () => {
        setUnread(cache, 0);
        duringWrite = second.data;
      });
      const second = observe(cache, unread);

      setUnread(cache, 5);

      expect(first.data).toEqual(userData({ unread: 0 }));
      expect(second.seen).toEqual([userData({ unread: 5 }), userData({ unread: 0 })]);
      expect(duringWrite).toEqual(userData({ unread: 0 }));
    });

    it('reach another query in order if they are optimistic, and when they are rolled back', () => {
      const cache = new Cache(schema);
      setUnread(cache, 0);
      onFirstChange(cache, unread, () => cache.writeOptimistic('read', unread, {}, userData({ unread: 0 })));
      const second = observe(cache, unread);

      setUnread(cache, 5);
      expect(second.seen).toEqual([userData({ unread: 5 }), userData({ unread: 0 })]);

      onFirstChange(cache, unread, () => setUnread(cache, 7));
      const last = observe(cache, unread);
      cache.removeOptimistic('read');
      expect(last.seen).toEqual([userData({ unread: 5 }), userData({ unread: 7 })]);
    });

    it('reach a query once each if it makes one while it waits for others', () => {
      const cache = new Cache(schema);
      cache.writeQuery(posts, {}, list('1'));
      onFirstChange(cache, posts, () => cache.writeQuery(posts, {}, list('1', '2', '3')));
      const second = onFirstChange(cache, posts, () => cache.writeQuery(posts, {}, list('1', '2', '3', '4')));

      cache.writeQuery(posts, {}, list('1', '2'));

      expect(second.seen).toEqual([list('1', '2'), list('1', '2', '3'), list('1', '2', '3', '4')]);
    });

    it('do not apply a change twice to a query that they mark as stale', () => {
      const cache = new Cache(schema);
      cache.writeQuery(posts, {}, list('1'));
      onFirstChange(cache, posts, () => cache.invalidate({ __typename: 'Query' }));
      const second = observe(cache, posts);

      cache.writeQuery(posts, {}, list('1', '2'));

      expect(second.data).toEqual(list('1', '2'));
    });

    it('do not apply a change twice to a query whose stale data they refresh', () => {
      const cache = new Cache(schema);
      const both = createArtifact('query', 'GetBoth', [...posts.selections, ...unread.selections]);
      cache.writeQuery(both, {}, { ...list('1'), ...userData({ unread: 0 }) });
      onFirstChange(cache, posts, () => setUnread(cache, 0));
      const second = observe(cache, both);
      cache.invalidate({ __typename: 'User', id: '1' });

      cache.writeQuery(posts, {}, list('1', '2'));

      expect(second.data).toEqual({ ...list('1', '2'), ...userData({ unread: 0 }) });
    });

    it('notify a query once when they mark it as stale or fresh before its turn', () => {
      const cache = new Cache(schema);
      setUnread(cache, 0);
      onFirstChange(cache, unread, () => setUnread(cache, 0));
      const second = observe(cache, unread);

      cache.invalidate({ __typename: 'User', id: '1' });

      expect(second.seen).toHaveLength(1);
      expect(cache.readQuery(unread, {}).stale).toBe(false);
    });

    it('do not notify a query that they unsubscribe', () => {
      const cache = new Cache(schema);
      setUnread(cache, 0);
      onFirstChange(cache, unread, () => second.unsubscribe());
      const second = observe(cache, unread);

      setUnread(cache, 5);
      setUnread(cache, 6);

      expect(second.seen).toEqual([]);
    });

    it('do not notify a query again after it unsubscribed itself', () => {
      const cache = new Cache(schema);
      setUnread(cache, 0);
      onFirstChange(cache, unread, () => setUnread(cache, 6));
      const second = observe(cache, unread, () => second.unsubscribe());

      setUnread(cache, 5);

      expect(second.seen).toEqual([userData({ unread: 5 })]);
    });

    it('do not send the change that caused them to a query that they subscribe', () => {
      const cache = new Cache(schema);
      cache.writeQuery(posts, {}, list('1'));
      let added: ReturnType<typeof observe> | undefined;
      onFirstChange(cache, posts, () => {
        added = observe(cache, posts);
      });

      cache.writeQuery(posts, {}, list('1', '2'));
      expect(added).toMatchObject({ data: list('1', '2'), seen: [] });

      cache.writeQuery(posts, {}, list('1', '2', '3'));
      expect(added?.data).toEqual(list('1', '2', '3'));
    });

    it('reach a query in order after a listener threw before its turn', () => {
      const cache = new Cache(schema);
      cache.writeQuery(posts, {}, list('1'));
      onFirstChange(cache, posts, () => {
        throw new Error('listener');
      });
      const second = observe(cache, posts);

      expect(() => cache.writeQuery(posts, {}, list('1', '2'))).toThrow('listener');
      expect(second.seen).toEqual([]);

      cache.writeQuery(posts, {}, list('1', '2', '3'));
      expect(second.seen).toEqual([list('1', '2'), list('1', '2', '3')]);
    });

    it('reach a query that makes one and catches the error of another listener', () => {
      const cache = new Cache(schema);
      cache.writeQuery(posts, {}, list('1'));
      observe(cache, posts, (data) => {
        if (isEqual(data, list('1', '2', '3'))) throw new Error('listener');
      });
      const second = onFirstChange(cache, posts, () => {
        expect(() => cache.writeQuery(posts, {}, list('1', '2', '3'))).toThrow('listener');
      });

      cache.writeQuery(posts, {}, list('1', '2'));

      expect(second.seen).toEqual([list('1', '2'), list('1', '2', '3')]);
    });

    describe('with an optimistic layer', () => {
      const both = createArtifact('query', 'GetBoth', [user('unread', 'seen')]);
      const seen = createArtifact('mutation', 'SetSeen', [user('seen')]);

      it('reach a query before it hears that a rollback took a field away', () => {
        const cache = new Cache(schema);
        setUnread(cache, 0);
        cache.writeOptimistic('seen', seen, {}, userData({ seen: true }));
        onFirstChange(cache, unread, () => cache.removeOptimistic('seen'));
        const notifications: CacheNotification[] = [];
        cache.subscribeQuery(both, {}, (notification) => notifications.push(notification));

        setUnread(cache, 5);

        expect(notifications).toEqual([
          { type: 'patch', patches: [{ type: 'set', path: ['user', 'unread'], value: 5 }] },
          { type: 'lost' },
        ]);
      });

      it('do not separate the rollback from the result that replaces the layer', () => {
        const cache = new Cache(schema);
        cache.writeQuery(both, {}, userData({ unread: 0, seen: 0 }));
        cache.writeOptimistic('layer', both, {}, userData({ unread: 1, seen: 1 }));
        onFirstChange(cache, both, () => setUnread(cache, 9));
        const second = observe(cache, both);

        cache.writeQuery(both, {}, userData({ unread: 2, seen: 2 }), 'layer');

        expect(second.seen).toEqual([userData({ unread: 2, seen: 2 }), userData({ unread: 9, seen: 2 })]);
      });

      it('come after the first data of a query if they replace a layer', () => {
        const cache = new Cache(schema);
        setUnread(cache, 0);
        onFirstChange(cache, unread, () => cache.writeQuery(both, {}, userData({ unread: 2, seen: 2 }), 'layer'));
        const second = observe(cache, both);

        cache.writeOptimistic('layer', both, {}, userData({ unread: 1, seen: 1 }));

        expect(second.seen).toEqual([userData({ unread: 1, seen: 1 }), userData({ unread: 2, seen: 2 })]);
      });
    });

    it('work for many queries that each make one', () => {
      const cache = new Cache(schema);
      const fields = Array.from({ length: 3000 }, (_, i) => `seen${i}`);
      const write = (...names: [string, unknown][]) =>
        cache.writeQuery(
          createArtifact('mutation', 'Write', [user(...names.map(([name]) => name))]),
          {},
          userData(Object.fromEntries(names)),
        );
      write(['unread', 0], ...fields.map((name): [string, unknown] => [name, false]));
      const queries = fields.map((name) =>
        onFirstChange(cache, createArtifact('query', name, [user('unread', name)]), () => write([name, true])),
      );

      setUnread(cache, 5);

      const wrong = queries.filter(({ data }, i) => !isEqual(data, userData({ unread: 5, [fields[i]!]: true })));
      expect(wrong).toEqual([]);
    });
  });

  describe('rollback of an optimistic layer', () => {
    const field = (name: string, selections?: Selection[], type = 'String'): Selection => ({
      kind: 'Field',
      name,
      type,
      ...(selections && { selections }),
    });
    const user = (...selections: Selection[]) =>
      createArtifact('query', 'GetUser', [field('user', [field('__typename'), field('id'), ...selections], 'User')]);
    const userData = (data: Record<string, unknown>) => ({ user: { __typename: 'User', id: '1', ...data } });
    const theme = (...selections: Selection[]) => field('theme', selections);

    const owner = field('owner', [field('__typename'), field('id'), field('name')], 'User');
    const everything = user(
      field('name'),
      theme(field('color'), field('size'), field('accent', [field('color'), field('size')]), owner),
      field('shades', [field('color'), field('size')]),
    );
    const everythingData = userData({
      name: 'Alice',
      theme: {
        color: 'red',
        size: 0,
        accent: { color: 'pink', size: 0 },
        owner: { __typename: 'User', id: '8', name: 'Owner' },
      },
      shades: [
        { color: 'light red', size: 0 },
        { color: 'dark red', size: 0 },
      ],
    });

    const colorOnly = user(theme(field('color')));
    const sizeOnly = user(theme(field('size')));

    // Each write gets a number, so that its values differ from those of the other writes.
    const writes: Record<string, [Artifact<'query'>, (n: number) => Record<string, unknown>]> = {
      name: [user(field('name')), (n) => userData({ name: `Name ${n}` })],
      'the same name': [user(field('name')), () => userData({ name: 'Bob' })],
      color: [colorOnly, (n) => userData({ theme: { color: `color ${n}` } })],
      'color and size': [
        user(
          { kind: 'FragmentSpread', name: 'ThemeColor', selections: [theme(field('color'))] },
          { kind: 'FragmentSpread', name: 'ThemeSize', selections: [theme(field('size'))] },
        ),
        (n) => userData({ theme: { size: n, color: `color ${n}` } }),
      ],
      'no theme': [colorOnly, () => userData({ theme: null })],
      accent: [
        user(theme(field('accent', [field('color')]))),
        (n) => userData({ theme: { accent: { color: `${n}` } } }),
      ],
      owner: [
        user(theme(owner)),
        (n) => userData({ theme: { owner: { __typename: 'User', id: `9${n}`, name: `Owner ${n}` } } }),
      ],
      shades: [
        user(field('shades', [field('color')])),
        (n) => userData({ shades: Array.from({ length: n + 1 }, (_, i) => ({ color: `shade ${n} ${i}` })) }),
      ],
    };

    const bases: Record<string, () => Cache> = {
      'an empty cache': () => new Cache(schema),
      'a written cache': () => {
        const cache = new Cache(schema);
        cache.writeQuery(everything, {}, everythingData);
        return cache;
      },
      'a hydrated cache': () => {
        const cache = new Cache(schema);
        cache.hydrate(bases['a written cache']!().extract());
        return cache;
      },
    };

    // A rollback leaves fields without a value and records without fields, which reads treat as missing.
    const contents = (cache: Cache): Record<string, unknown> => {
      const { storage } = cache.extract() as unknown as { storage: Record<string, Record<string, unknown>> };
      const records = Object.entries(storage).map(([key, record]) => [
        key,
        Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)),
      ]);
      return Object.fromEntries(records.filter(([, record]) => Object.keys(record as object).length > 0)) as Record<
        string,
        unknown
      >;
    };

    const permutations = (items: number[]): number[][] =>
      items.length === 0
        ? [[]]
        : items.flatMap((item) => permutations(items.filter((other) => other !== item)).map((rest) => [item, ...rest]));

    // One test for each base and first write, so that none of them gets near the time limit.
    const cases = Object.keys(bases).flatMap((base) => Object.keys(writes).map((first) => [base, first] as const));

    it.each(cases)('leaves %s as if the layer had never been written, starting with %s', (base, first) => {
      const names = Object.keys(writes);
      const run = (cache: Cache, sequence: string[], isLayer: (n: number) => boolean, skipped: Set<number>) => {
        for (const [n, name] of sequence.entries()) {
          if (skipped.has(n)) continue;
          const [artifact, data] = writes[name]!;
          if (isLayer(n)) cache.writeOptimistic(`${n}`, artifact, {}, data(n));
          else cache.writeQuery(artifact, {}, data(n));
        }
        return cache;
      };

      // The same writes are left in many cases, so each expected result is computed once.
      const expected = new Map<string, Record<string, unknown>>();
      const contentsWithout = (sequence: string[], removed: Set<number>) => {
        const key = sequence.map((name, n) => (removed.has(n) ? '' : name)).join(',');
        let result = expected.get(key);
        if (!result) {
          result = contents(run(bases[base]!(), sequence, () => false, removed));
          expected.set(key, result);
        }
        return result;
      };

      const failures: string[] = [];
      for (const sequence of names.flatMap((second) => names.map((third) => [first, second, third]))) {
        for (const layers of [[0], [1], [0, 1], [0, 2], [0, 1, 2]]) {
          for (const order of permutations(layers)) {
            const cache = run(bases[base]!(), sequence, (n) => layers.includes(n), new Set());
            const removed = new Set<number>();
            for (const layer of order) {
              cache.removeOptimistic(`${layer}`);
              removed.add(layer);
              if (!isEqual(contents(cache), contentsWithout(sequence, removed))) {
                failures.push(`${sequence.join(', ')}; layers ${layers.join(',')}; removed ${[...removed].join(',')}`);
              }
            }
          }
        }
      }

      expect(failures).toEqual([]);
    });

    it('restores an object without a key for a subscribed query', () => {
      const cache = bases['a written cache']!();
      const listener = vi.fn();
      const { data } = cache.subscribeQuery(colorOnly, {}, listener);

      cache.writeOptimistic('layer', colorOnly, {}, userData({ theme: { color: 'blue' } }));
      cache.removeOptimistic('layer');

      expect(data).toEqual(userData({ theme: { color: 'red' } }));
      expect(listener.mock.calls).toEqual([
        [{ type: 'patch', patches: [{ type: 'set', path: ['user', 'theme'], value: { color: 'blue' } }] }],
        [{ type: 'patch', patches: [{ type: 'set', path: ['user', 'theme'], value: { color: 'red' } }] }],
      ]);
    });

    it.each([
      ['an object', (value: unknown) => value],
      ['a list', (value: unknown) => [value]],
      ['a list of lists', (value: unknown) => [[value]]],
    ])('gives a query of a hydrated cache the data of %s, not the stored form', (_, wrap) => {
      const server = new Cache(schema);
      server.writeQuery(colorOnly, {}, userData({ theme: wrap({ color: 'red' }) }));
      const cache = new Cache(schema);
      cache.hydrate(server.extract());
      const listener = vi.fn();
      cache.subscribeQuery(colorOnly, {}, listener);

      cache.writeOptimistic('layer', colorOnly, {}, userData({ theme: wrap({ color: 'blue' }) }));
      cache.removeOptimistic('layer');

      const patch = (color: string) => ({ type: 'set', path: ['user', 'theme'], value: wrap({ color }) });
      expect(listener.mock.calls).toEqual([
        [{ type: 'patch', patches: [patch('blue')] }],
        [{ type: 'patch', patches: [patch('red')] }],
      ]);
    });

    it('keeps what a later layer wrote to another field of the object', () => {
      const cache = bases['a written cache']!();
      const both = user(theme(field('color'), field('size')));

      cache.writeOptimistic('color', colorOnly, {}, userData({ theme: { color: 'blue' } }));
      cache.writeOptimistic('size', sizeOnly, {}, userData({ theme: { size: 5 } }));

      cache.removeOptimistic('color');
      expect(cache.readQuery(both, {}).data).toEqual(userData({ theme: { color: 'red', size: 5 } }));

      cache.removeOptimistic('size');
      expect(cache.readQuery(both, {}).data).toEqual(userData({ theme: { color: 'red', size: 0 } }));
    });

    it('keeps a list that the server sent while the layer was open', () => {
      const users = createArtifact('query', 'GetUsers', [field('users', [field('__typename'), field('id')], '[User]')]);
      const list = (...ids: string[]) => ({ users: ids.map((id) => ({ __typename: 'User', id })) });
      const cache = new Cache(schema);
      cache.writeQuery(users, {}, list('1'));
      let data: unknown;
      ({ data } = cache.subscribeQuery(users, {}, (notification) => {
        if (notification.type === 'patch') data = applyPatchesImmutable(data, notification.patches);
      }));

      cache.writeOptimistic('layer', users, {}, list('1', '2'));
      expect(data).toEqual(list('1', '2'));

      cache.writeQuery(users, {}, list('1', '2', '3'));
      cache.removeOptimistic('layer');

      expect(data).toEqual(list('1', '2', '3'));
      expect(cache.readQuery(users, {}).data).toEqual(list('1', '2', '3'));
    });

    it('does not bring back data that was cleared', () => {
      const cache = bases['a written cache']!();
      cache.writeOptimistic('layer', user(), {}, { user: { __typename: 'User', id: '2' } });

      cache.clear();
      cache.removeOptimistic('layer');

      expect(contents(cache)).toEqual({});
    });
  });
});
