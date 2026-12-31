import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cacheExchange } from './cache.ts';
import { httpExchange } from './http.ts';
import { retryExchange } from './retry.ts';
import { makeTestOperation, makeTestForward, testExchange, makeTestClient } from './test-utils.ts';
import type { SchemaMeta, Artifact, FragmentRefs, Selection } from '@mearie/shared';
import type { Operation, RequestOperation, Exchange, ExchangeIO, OperationResult } from '../exchange.ts';
import { Client, type FetchPolicy } from '../client.ts';
import { GraphQLError } from '../errors.ts';
import { pipe } from '../stream/pipe.ts';
import { subscribe } from '../stream/sinks/subscribe.ts';
import { peek } from '../stream/sinks/peek.ts';
import { publish } from '../stream/sinks/publish.ts';
import { makeSubject } from '../stream/sources/make-subject.ts';
import { map } from '../stream/operators/map.ts';
import { filter } from '../stream/operators/filter.ts';
import { share } from '../stream/operators/share.ts';
import { initialize } from '../stream/operators/initialize.ts';
import { finalize } from '../stream/operators/finalize.ts';
import { mergeMap } from '../stream/operators/merge-map.ts';
import { fromPromise } from '../stream/sources/from-promise.ts';
import type { Source } from '../stream/types.ts';
import { fromValue } from '../stream/index.ts';
import { FragmentRefKey } from '../cache/constants.ts';
import { applyPatchesImmutable, applyPatchesMutable } from '../cache/patch.ts';

const schema: SchemaMeta = {
  entities: {
    User: { keyFields: ['id'] },
    Post: { keyFields: ['id'] },
  },
  inputs: {},
  scalars: {},
};

const client = makeTestClient({ schema });

describe('cacheExchange', () => {
  describe('fetch policies', () => {
    describe('cache-first', () => {
      it('should return cached data if available', async () => {
        const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
        const forward = makeTestForward((op) => ({
          operation: op,
          data: { user: { id: '1', name: 'Alice' } },
        }));
        const operation = makeTestOperation({ kind: 'query', name: 'GetUser' });

        const results1 = await testExchange(exchange, forward, [operation], client);
        const results2 = await testExchange(exchange, forward, [operation], client);

        expect(results1).toHaveLength(1);
        expect(results2).toHaveLength(1);
      });

      it('should forward to network if cache miss', async () => {
        const forwardedOps: Operation[] = [];
        const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
        const forward = makeTestForward((op) => {
          forwardedOps.push(op);
          return { operation: op, data: { test: true } };
        });
        const operation = makeTestOperation({
          kind: 'query',
          selections: [{ kind: 'Field', name: 'test', type: 'Boolean' }],
        });

        await testExchange(exchange, forward, [operation], client);

        expect(forwardedOps.length).toBeGreaterThan(0);
      });

      it('should not forward if cache hit', async () => {
        const forwardedOps: Operation[] = [];
        const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
        const forward = makeTestForward((op) => {
          forwardedOps.push(op);
          return { operation: op, data: { test: true } };
        });
        const operation = makeTestOperation({ kind: 'query', name: 'GetData' });

        await testExchange(exchange, forward, [operation], client);
        forwardedOps.length = 0;

        await testExchange(exchange, forward, [operation], client);

        expect(forwardedOps).toHaveLength(0);
      });
    });

    describe('cache-and-network', () => {
      it('should return cached data immediately', async () => {
        const exchange = cacheExchange({ fetchPolicy: 'cache-and-network' });
        const forward = makeTestForward((op) => ({
          operation: op,
          data: { test: true },
        }));
        const operation = makeTestOperation({
          kind: 'query',
          selections: [{ kind: 'Field', name: 'test', type: 'Boolean' }],
        });

        const results1 = await testExchange(exchange, forward, [operation], client);
        const results2 = await testExchange(exchange, forward, [operation], client);

        expect(results1).toHaveLength(1);
        expect(results2.length).toBeGreaterThan(0);
      });

      it('should forward to network always', async () => {
        const forwardedOps: Operation[] = [];
        const exchange = cacheExchange({ fetchPolicy: 'cache-and-network' });
        const forward = makeTestForward((op) => {
          forwardedOps.push(op);
          return { operation: op, data: { test: true } };
        });
        const operation = makeTestOperation({ kind: 'query', name: 'GetData' });

        await testExchange(exchange, forward, [operation], client);
        const count1 = forwardedOps.length;
        await testExchange(exchange, forward, [operation], client);
        const count2 = forwardedOps.length;

        expect(count2).toBeGreaterThan(count1);
      });

      it('should emit cache data then network data', async () => {
        const exchange = cacheExchange({ fetchPolicy: 'cache-and-network' });
        const forward = makeTestForward((op) => ({
          operation: op,
          data: { network: true },
        }));
        const operation = makeTestOperation({ kind: 'query', name: 'GetData' });

        await testExchange(exchange, forward, [operation], client);
        const results = await testExchange(exchange, forward, [operation], client);

        expect(results.length).toBeGreaterThan(0);
      });
    });

    describe('network-only', () => {
      it('should always forward to network', async () => {
        const forwardedOps: Operation[] = [];
        const exchange = cacheExchange({ fetchPolicy: 'network-only' });
        const forward = makeTestForward((op) => {
          forwardedOps.push(op);
          return { operation: op, data: { test: true } };
        });
        const operation = makeTestOperation({ kind: 'query', name: 'GetData' });

        await testExchange(exchange, forward, [operation], client);
        const count1 = forwardedOps.length;
        await testExchange(exchange, forward, [operation], client);
        const count2 = forwardedOps.length;

        expect(count2).toBeGreaterThan(count1);
      });

      it('should not read from cache', async () => {
        const exchange = cacheExchange({ fetchPolicy: 'network-only' });
        const forward = makeTestForward((op) => ({
          operation: op,
          data: { network: true },
        }));
        const operation = makeTestOperation({ kind: 'query' });

        const results = await testExchange(exchange, forward, [operation], client);

        expect(results).toHaveLength(1);
        expect(results[0]!.data).toEqual({ network: true });
      });

      it('should write network response to cache', async () => {
        const exchange = cacheExchange({ fetchPolicy: 'network-only' });
        const forward = makeTestForward((op) => ({
          operation: op,
          data: { test: true },
        }));
        const operation = makeTestOperation({ kind: 'query', name: 'GetData' });

        const results = await testExchange(exchange, forward, [operation], client);

        expect(results).toHaveLength(1);
        expect(results[0]!.data).toEqual({ test: true });
      });
    });

    describe('cache-only', () => {
      it('should return cached data only', async () => {
        const exchange = cacheExchange({ fetchPolicy: 'cache-only' });
        const forward = makeTestForward((op) => ({
          operation: op,
          data: { test: true },
        }));
        const operation = makeTestOperation({ kind: 'query', name: 'GetData' });

        await testExchange(exchange, forward, [operation], client);

        const forwardedOps: Operation[] = [];
        const forward2 = makeTestForward((op) => {
          forwardedOps.push(op);
          return { operation: op };
        });
        const exchange2 = cacheExchange({ fetchPolicy: 'cache-only' });
        await testExchange(exchange2, forward2, [operation], client);

        expect(forwardedOps).toHaveLength(0);
      });

      it('should not forward to network', async () => {
        const forwardedOps: Operation[] = [];
        const exchange = cacheExchange({ fetchPolicy: 'cache-only' });
        const forward = makeTestForward((op) => {
          forwardedOps.push(op);
          return { operation: op, data: { test: true } };
        });
        const operation = makeTestOperation({ kind: 'query' });

        await testExchange(exchange, forward, [operation], client);

        expect(forwardedOps).toHaveLength(0);
      });

      it('should return null if cache miss', async () => {
        const exchange = cacheExchange({ fetchPolicy: 'cache-only' });
        const forward = makeTestForward();
        const operation = makeTestOperation({
          kind: 'query',
          selections: [{ kind: 'Field', name: 'test', type: 'Boolean' }],
        });

        const results = await testExchange(exchange, forward, [operation], client);

        expect(results[0]!.data).toBeNull();
      });

      describe('when the data arrives later', () => {
        const field = (name: string): Selection => ({ kind: 'Field', name, type: 'String' });
        const user = (...selections: Selection[]): Selection => ({
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections,
        });
        const key = [field('__typename'), field('id')];

        const createTestClient = () => {
          const requests: string[] = [];
          const http: Exchange = () => ({
            name: 'http',
            io: (ops$) =>
              pipe(
                ops$,
                filter((op): op is RequestOperation => op.variant === 'request'),
                map((op) => {
                  requests.push(op.artifact.name);
                  return { operation: op, data: op.variables, errors: [] };
                }),
              ),
          });
          const testClient = new Client({ schema, scalars: {}, exchanges: [cacheExchange(), http] });

          // The server answers with the variables.
          const write = (
            kind: 'query' | 'mutation',
            name: string,
            data: Record<string, unknown>,
            fields: Selection[],
          ) =>
            kind === 'query'
              ? testClient.query({ kind, name, body: '', selections: fields }, data, { fetchPolicy: 'network-only' })
              : testClient.mutation({ kind, name, body: '', selections: fields }, data);

          const watch = (selections: Selection[]) => {
            const results: Pick<OperationResult, 'data' | 'metadata'>[] = [];
            const stop = pipe(
              testClient.executeQuery(
                { kind: 'query', name: 'CacheOnly', body: '', selections },
                {},
                { fetchPolicy: 'cache-only' },
              ),
              subscribe({ next: ({ data, metadata }) => results.push({ data, metadata }) }),
            );
            return { results, stop };
          };

          return { testClient, requests, write, watch };
        };

        it('should stay null until all of it is cached and then follow changes', async () => {
          const { requests, write, watch } = createTestClient();
          const { results, stop } = watch([field('version'), user(...key, field('name'))]);

          await write('query', 'Version', { version: '1' }, [field('version')]);
          await write('query', 'UserId', { user: { __typename: 'User', id: '1' } }, [user(...key)]);
          expect(results).toEqual([{ data: null }]);

          const alice = { __typename: 'User', id: '1', name: 'Alice' };
          await write('query', 'UserName', { user: alice }, [user(...key, field('name'))]);
          expect(results.slice(1)).toEqual([{ data: { version: '1', user: alice } }]);

          await write('mutation', 'Rename', { user: { ...alice, name: 'Bob' } }, [user(...key, field('name'))]);
          expect(results.slice(2)).toEqual([
            { metadata: { cache: { patches: [{ type: 'set', path: ['user', 'name'], value: 'Bob' }] } } },
          ]);

          stop();
          await write('mutation', 'RenameAgain', { user: { ...alice, name: 'Carol' } }, [user(...key, field('name'))]);
          expect(results).toHaveLength(3);
          expect(requests).toEqual(['Version', 'UserId', 'UserName', 'Rename', 'RenameAgain']);
        });

        it('should show it once a fragment has all fields of an object without a key', async () => {
          const address = (name: string): Selection => ({
            kind: 'Field',
            name: 'address',
            type: 'Address',
            selections: [field(name)],
          });
          const { write, watch } = createTestClient();
          const { results, stop } = watch([
            user(...key, { kind: 'FragmentSpread', name: 'City', selections: [address('city')] }),
          ]);

          const alice = { __typename: 'User', id: '1' };
          await write('query', 'Street', { user: { ...alice, address: { street: 'Main' } } }, [
            user(...key, address('street')),
          ]);
          expect(results).toEqual([{ data: null }]);

          await write('query', 'City', { user: { ...alice, address: { city: 'Paris' } } }, [
            user(...key, address('city')),
          ]);
          expect(results).toHaveLength(2);
          expect(results[1]!.data).toMatchObject({ user: alice });
          stop();
        });

        it('should show its first data before a change that another query makes when it gets its own', async () => {
          const { testClient, write, watch } = createTestClient();
          const users: Selection[] = [{ kind: 'Field', name: 'users', type: 'User', array: true, selections: key }];
          const first = { __typename: 'User', id: '1' };
          const both = { users: [first, { __typename: 'User', id: '2' }] };

          const stopOther = pipe(
            testClient.executeQuery(
              { kind: 'query', name: 'Other', body: '', selections: users },
              {},
              { fetchPolicy: 'cache-only' },
            ),
            subscribe({
              next: ({ data }) => {
                if (data) void write('mutation', 'Add', both, users);
              },
            }),
          );
          const { results, stop } = watch(users);

          await write('query', 'Users', { users: [first] }, users);

          const patch = {
            type: 'splice',
            path: ['users'],
            index: 1,
            deleteCount: 0,
            items: [{ __typename: 'User', id: '2' }],
          };
          expect(results).toEqual([
            { data: null },
            { data: { users: [first] } },
            { metadata: { cache: { patches: [patch] } } },
          ]);
          stop();
          stopOther();
        });

        it('should mark it as stale if a part of it was invalidated before', async () => {
          const { testClient, write, watch } = createTestClient();
          await write('query', 'Version', { version: '1' }, [field('version')]);
          const { results, stop } = watch([field('version'), field('viewer')]);

          testClient.extension('cache').invalidate({ __typename: 'Query', $field: 'version' });
          await write('query', 'Viewer', { viewer: 'Alice' }, [field('viewer')]);

          expect(results).toEqual([
            { data: null },
            { data: { version: '1', viewer: 'Alice' }, metadata: { cache: { stale: true } } },
          ]);
          stop();
        });

        it('should not answer a cache-first query that waits for its own request', async () => {
          const http: Exchange = () => ({
            name: 'http',
            io: (ops$) =>
              pipe(
                ops$,
                filter((op): op is RequestOperation => op.variant === 'request' && op.artifact.kind === 'mutation'),
                map((op) => ({ operation: op, data: op.variables, errors: [] })),
              ),
          });
          const testClient = new Client({ schema, scalars: {}, exchanges: [cacheExchange(), http] });
          const selections = [field('version')];
          const results: OperationResult[] = [];
          const stop = pipe(
            testClient.executeQuery({ kind: 'query', name: 'CacheFirst', body: '', selections }, {}),
            subscribe({ next: (result) => results.push(result) }),
          );

          await testClient.mutation({ kind: 'mutation', name: 'Write', body: '', selections }, { version: '1' });

          expect(results).toEqual([]);
          stop();
        });
      });
    });

    describe('per-operation overrides', () => {
      const userSelections: Selection[] = [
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

      it('should use network-only for a single operation over a cache-first default', async () => {
        const forwardedOps: Operation[] = [];
        let callCount = 0;
        const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
        const forward = makeTestForward((op) => {
          forwardedOps.push(op);
          callCount++;
          return {
            operation: op,
            data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
          };
        });
        const seedOperation = makeTestOperation({
          kind: 'query',
          name: 'PerOperationUser',
          key: 'per-op-network-seed',
          selections: userSelections,
        });
        const networkOnlyOperation = makeTestOperation({
          kind: 'query',
          name: 'PerOperationUser',
          key: 'per-op-network-only',
          selections: userSelections,
          metadata: { cache: { fetchPolicy: 'network-only' } },
        });

        const results = await testExchange(exchange, forward, [seedOperation, networkOnlyOperation], client);

        expect(forwardedOps.map((op) => op.key)).toEqual(['per-op-network-seed', 'per-op-network-only']);
        expect(results.find((result) => result.operation.key === 'per-op-network-only')!.data).toEqual({
          user: { __typename: 'User', id: '1', name: 'Bob' },
        });
      });

      it('should use cache-first for a single operation over a network-only default', async () => {
        const forwardedOps: Operation[] = [];
        const exchange = cacheExchange({ fetchPolicy: 'network-only' });
        const forward = makeTestForward((op) => {
          forwardedOps.push(op);
          return {
            operation: op,
            data: { user: { __typename: 'User', id: '1', name: 'Alice' } },
          };
        });
        const seedOperation = makeTestOperation({
          kind: 'query',
          name: 'PerOperationCachedUser',
          key: 'per-op-cache-seed',
          selections: userSelections,
        });
        const cacheFirstOperation = makeTestOperation({
          kind: 'query',
          name: 'PerOperationCachedUser',
          key: 'per-op-cache-first',
          selections: userSelections,
          metadata: { cache: { fetchPolicy: 'cache-first' } },
        });

        const results = await testExchange(exchange, forward, [seedOperation, cacheFirstOperation], client);

        expect(forwardedOps.map((op) => op.key)).toEqual(['per-op-cache-seed']);
        expect(results.find((result) => result.operation.key === 'per-op-cache-first')!.data).toEqual({
          user: { __typename: 'User', id: '1', name: 'Alice' },
        });
      });

      it('should use cache-and-network for a single operation over a cache-first default', async () => {
        const forwardedOps: Operation[] = [];
        let callCount = 0;
        const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
        const forward = makeTestForward((op) => {
          forwardedOps.push(op);
          callCount++;
          return {
            operation: op,
            data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
          };
        });
        const seedOperation = makeTestOperation({
          kind: 'query',
          name: 'PerOperationCacheAndNetworkUser',
          key: 'per-op-cache-and-network-seed',
          selections: userSelections,
        });
        const cacheAndNetworkOperation = makeTestOperation({
          kind: 'query',
          name: 'PerOperationCacheAndNetworkUser',
          key: 'per-op-cache-and-network',
          selections: userSelections,
          metadata: { cache: { fetchPolicy: 'cache-and-network' } },
        });

        const results = await testExchange(exchange, forward, [seedOperation, cacheAndNetworkOperation], client);
        const cacheAndNetworkResults = results.filter((result) => result.operation.key === 'per-op-cache-and-network');

        expect(forwardedOps.map((op) => op.key)).toEqual(['per-op-cache-and-network-seed', 'per-op-cache-and-network']);
        expect(cacheAndNetworkResults[0]!.data).toEqual({
          user: { __typename: 'User', id: '1', name: 'Alice' },
        });
        expect(cacheAndNetworkResults).toContainEqual(
          expect.objectContaining({
            metadata: {
              cache: {
                patches: [{ type: 'set', path: ['user', 'name'], value: 'Bob' }],
              },
            },
          }),
        );
      });

      it('should use cache-only for a single operation over a network-only default', async () => {
        const forwardedOps: Operation[] = [];
        const exchange = cacheExchange({ fetchPolicy: 'network-only' });
        const forward = makeTestForward((op) => {
          forwardedOps.push(op);
          return { operation: op, data: { test: true } };
        });
        const operation = makeTestOperation({
          kind: 'query',
          key: 'per-op-cache-only',
          selections: [{ kind: 'Field', name: 'test', type: 'Boolean' }],
          metadata: { cache: { fetchPolicy: 'cache-only' } },
        });

        const results = await testExchange(exchange, forward, [operation], client);

        expect(forwardedOps).toHaveLength(0);
        expect(results[0]!.data).toBeNull();
      });
    });
  });

  describe('query operations', () => {
    it('should read query from cache', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { test: true },
      }));
      const operation = makeTestOperation({ kind: 'query', name: 'GetData' });

      await testExchange(exchange, forward, [operation], client);
      const results = await testExchange(exchange, forward, [operation], client);

      expect(results[0]!.data).toBeDefined();
    });

    it('should subscribe to query updates', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { count: 1 },
      }));
      const operation = makeTestOperation({ kind: 'query', name: 'GetCount' });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results).toHaveLength(1);
    });

    it('should write query result to cache', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { test: true },
      }));
      const operation = makeTestOperation({ kind: 'query', name: 'GetData' });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results).toHaveLength(1);
      expect(results[0]!.data).toBeDefined();
    });

    it('should handle cache misses', async () => {
      const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { test: true },
      }));
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results).toHaveLength(1);
    });
  });

  describe('fragment operations', () => {
    it('should read fragment from cache', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward();
      const fragmentRef = { __key: 'User:1', __typename: 'User' };
      const operation = makeTestOperation({
        kind: 'fragment',
        metadata: { fragment: { ref: fragmentRef } },
      });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results).toHaveLength(1);
    });

    it('should subscribe to fragment updates', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward();
      const fragmentRef = { __key: 'User:1', __typename: 'User' };
      const operation = makeTestOperation({
        kind: 'fragment',
        metadata: { fragment: { ref: fragmentRef } },
      });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results).toHaveLength(1);
    });

    it('should require fragment.ref in metadata', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'fragment' });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results[0]!.errors).toBeDefined();
    });

    it('should error if fragment.ref missing', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'fragment' });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results[0]!.errors).toHaveLength(1);
      expect(results[0]!.errors![0]!.message).toContain('fragment.ref');
    });
  });

  describe('fragment array operations', () => {
    it('should read fragment array from cache', async () => {
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request' || op.artifact?.kind !== 'query') return { operation: op };
        return {
          operation: op,
          data: {
            users: [
              { __typename: 'User', id: '1', name: 'Alice' },
              { __typename: 'User', id: '2', name: 'Bob' },
            ],
          },
        };
      });

      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUsers',
        key: 'query-1',
        selections: [
          {
            kind: 'Field',
            name: 'users',
            type: 'User',
            array: true,
            selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
          },
        ],
      });

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'UserFragment',
        key: 'fragment-1',
        metadata: { fragment: { ref: [{ __fragmentRef: 'User:1' }, { __fragmentRef: 'User:2' }] } },
        selections: fragmentSelections,
      });

      const results = await testExchange(exchange, forward, [queryOp, fragmentOp], client);

      const fragmentResult = results.find((r) => r.operation.key === 'fragment-1');
      expect(fragmentResult).toBeDefined();
      expect(fragmentResult!.data).toEqual([
        { __typename: 'User', id: '1', name: 'Alice' },
        { __typename: 'User', id: '2', name: 'Bob' },
      ]);
    });

    it('should re-notify fragment array subscription when mutation updates an entity field', async () => {
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request') return { operation: op };

        if (op.artifact?.kind === 'query') {
          return {
            operation: op,
            data: {
              users: [
                { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' },
                { __typename: 'User', id: '2', name: 'Bob', email: 'bob@example.com' },
              ],
            },
          };
        } else if (op.artifact?.kind === 'mutation') {
          return {
            operation: op,
            data: { updateUser: { __typename: 'User', id: '1', email: 'alice-new@example.com' } },
          };
        }
        return { operation: op };
      });

      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'email', type: 'String' },
      ];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUsers',
        key: 'query-1',
        selections: [
          {
            kind: 'Field',
            name: 'users',
            type: 'User',
            array: true,
            selections: [{ kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections }],
          },
        ],
      });

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'UserFragment',
        key: 'fragment-1',
        metadata: { fragment: { ref: [{ __fragmentRef: 'User:1' }, { __fragmentRef: 'User:2' }] } },
        selections: fragmentSelections,
      });

      const mutationOp = makeTestOperation({
        kind: 'mutation',
        name: 'UpdateUser',
        key: 'mutation-1',
        selections: [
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
        ],
      });

      const results = await testExchange(exchange, forward, [queryOp, fragmentOp, mutationOp], client);

      const fragmentResults = results.filter((r) => r.operation.key === 'fragment-1');
      expect(fragmentResults.length).toBeGreaterThanOrEqual(2);
      expect(fragmentResults[0]!.data).toEqual([
        { __typename: 'User', id: '1', email: 'alice@example.com' },
        { __typename: 'User', id: '2', email: 'bob@example.com' },
      ]);
      const patches = fragmentResults[1]!.metadata?.cache?.patches;
      expect(patches).toBeDefined();
      expect(patches).toEqual([{ type: 'set', path: [0, 'email'], value: 'alice-new@example.com' }]);
    });
  });

  describe('mutation operations', () => {
    it('should forward mutations', async () => {
      const forwardedOps: Operation[] = [];
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op, data: { success: true } };
      });
      const operation = makeTestOperation({ kind: 'mutation' });

      await testExchange(exchange, forward, [operation], client);

      expect(forwardedOps).toHaveLength(1);
    });

    it('should write mutation result to cache', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { createUser: { id: '1', name: 'Alice' } },
      }));
      const operation = makeTestOperation({ kind: 'mutation' });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results).toHaveLength(1);
      expect(results[0]!.data).toEqual({ createUser: { id: '1', name: 'Alice' } });
    });

    it('should not read from cache for mutations', async () => {
      const forwardedOps: Operation[] = [];
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op, data: { test: true } };
      });
      const operation = makeTestOperation({ kind: 'mutation' });

      await testExchange(exchange, forward, [operation], client);
      await testExchange(exchange, forward, [operation], client);

      expect(forwardedOps).toHaveLength(2);
    });
  });

  describe('subscription operations', () => {
    it('should forward subscriptions', async () => {
      const forwardedOps: Operation[] = [];
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op, data: { test: true } };
      });
      const operation = makeTestOperation({ kind: 'subscription' });

      await testExchange(exchange, forward, [operation], client);

      expect(forwardedOps).toHaveLength(1);
    });

    it('should write subscription data to cache', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { message: 'Hello' },
      }));
      const operation = makeTestOperation({ kind: 'subscription' });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results).toHaveLength(1);
      expect(results[0]!.data).toEqual({ message: 'Hello' });
    });
  });

  describe('teardown handling', () => {
    it('should stop cache subscription on teardown', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { test: true },
      }));
      const operation = makeTestOperation({ kind: 'query', key: 'test-1' });
      const teardown = makeTestOperation({ variant: 'teardown', key: 'test-1' });

      const results = await testExchange(exchange, forward, [operation, teardown], client);

      expect(results.length).toBeGreaterThan(0);
    });

    it('should forward teardown operations', async () => {
      const forwardedOps: Operation[] = [];
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });
      const operation = makeTestOperation({ variant: 'teardown' });

      await testExchange(exchange, forward, [operation], client);

      expect(forwardedOps).toHaveLength(1);
    });
  });

  describe('cache updates', () => {
    it('should emit new data when cache updates', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { count: 1 },
      }));
      const operation = makeTestOperation({ kind: 'query', name: 'GetCount' });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results).toHaveLength(1);
    });

    it('should update all subscribers of same query', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { test: true },
      }));
      const op1 = makeTestOperation({ kind: 'query', name: 'GetData', variables: {} });
      const op2 = makeTestOperation({ kind: 'query', name: 'GetData', variables: {} });

      const results = await testExchange(exchange, forward, [op1, op2], client);

      expect(results.length).toBeGreaterThan(0);
    });

    it('should update fragment subscribers when entity changes', async () => {
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { user: { id: '1', name: 'Alice' } },
      }));
      const fragmentRef = { __key: 'User:1', __typename: 'User' };
      const fragment = makeTestOperation({ kind: 'fragment', metadata: { fragmentRef } });
      const query = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [fragment, query], client);

      expect(results.length).toBeGreaterThan(0);
    });

    it('should re-notify query subscription when mutation updates entity field', async () => {
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request') {
          return { operation: op };
        }

        if (op.artifact?.kind === 'query') {
          return {
            operation: op,
            data: { user: { __typename: 'User', id: '1', name: 'Alice' } },
          };
        } else if (op.artifact?.kind === 'mutation') {
          return {
            operation: op,
            data: { updateUser: { __typename: 'User', id: '1', name: 'Bob' } },
          };
        }
        return { operation: op };
      });

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        key: 'query-1',
        selections: [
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
        ],
      });

      const mutationOp = makeTestOperation({
        kind: 'mutation',
        name: 'UpdateUser',
        key: 'mutation-1',
        selections: [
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
        ],
      });

      const results = await testExchange(exchange, forward, [queryOp, mutationOp], client);

      expect(results).toHaveLength(3);
      expect(results[0]!.data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Alice' },
      });
      expect(results[1]!.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['user', 'name'],
        value: 'Bob',
      });
      expect(results[2]!.data).toEqual({
        updateUser: { __typename: 'User', id: '1', name: 'Bob' },
      });
    });

    it('should re-notify fragment subscription when mutation updates entity field', async () => {
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request') {
          return { operation: op };
        }

        if (op.artifact?.kind === 'query') {
          return {
            operation: op,
            data: { user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' } },
          };
        } else if (op.artifact?.kind === 'mutation') {
          return {
            operation: op,
            data: { updateUser: { __typename: 'User', id: '1', email: 'bob@example.com' } },
          };
        }
        return { operation: op };
      });

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        key: 'query-1',
        selections: [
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
        ],
      });

      const fragmentRef = { __fragmentRef: 'User:1' };
      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'UserFragment',
        key: 'fragment-1',
        metadata: { fragment: { ref: fragmentRef } },
        selections: [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'Field', name: 'email', type: 'String' },
        ],
      });

      const mutationOp = makeTestOperation({
        kind: 'mutation',
        name: 'UpdateUser',
        key: 'mutation-1',
        selections: [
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
        ],
      });

      const results = await testExchange(exchange, forward, [queryOp, fragmentOp, mutationOp], client);

      expect(results).toHaveLength(5);
      expect(results[0]!.data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Alice', email: 'alice@example.com' },
      });
      expect(results[1]!.data).toEqual({
        __typename: 'User',
        id: '1',
        email: 'alice@example.com',
      });
      expect(results[2]!.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['user', 'email'],
        value: 'bob@example.com',
      });
      expect(results[3]!.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['email'],
        value: 'bob@example.com',
      });
      expect(results[4]!.data).toEqual({
        updateUser: { __typename: 'User', id: '1', email: 'bob@example.com' },
      });
    });
  });

  describe('invalidation refetch', () => {
    it('should refetch query after cache invalidation', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          map((op) => {
            callCount++;
            return {
              operation: op,
              data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
            } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        key: 'q1',
        selections: [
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
        ],
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(callCount).toBe(1);
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0]!.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });

      result.extension.invalidate({ __typename: 'User', id: '1' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      expect(callCount).toBe(2);

      sub();
      vi.useRealTimers();
    });

    it('should refetch query for fragment-only selections after entity invalidation', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          map((op) => {
            callCount++;
            return {
              operation: op,
              data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
            } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        key: 'q1',
        selections: [
          {
            kind: 'Field',
            name: 'user',
            type: 'User',
            selections: fragmentSelections,
          },
        ],
      });

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'UserFragment',
        key: 'f1',
        metadata: { fragment: { ref: { __fragmentRef: 'User:1' } } },
        selections: fragmentSelections,
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      subject.next(fragmentOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      const beforeInvalidation = results.find((r) => r.operation.key === 'f1');
      expect(callCount).toBe(1);
      expect(beforeInvalidation!.data).toEqual({ __typename: 'User', id: '1', name: 'Alice' });

      result.extension.invalidate({ __typename: 'User', id: '1' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const fragmentResults = results.filter((r) => r.operation.key === 'f1');
      expect(callCount).toBe(2);
      const lastFragment = fragmentResults.at(-1)!;
      expect(lastFragment.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['name'],
        value: 'Bob',
      });

      sub();
      vi.useRealTimers();
    });

    it('should keep stale fragment data until query refetch after entity field invalidation', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          map((op) => {
            callCount++;
            return {
              operation: op,
              data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
            } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        key: 'q2',
        selections: [
          {
            kind: 'Field',
            name: 'user',
            type: 'User',
            selections: fragmentSelections,
          },
        ],
      });

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'UserFragment',
        key: 'f2',
        metadata: { fragment: { ref: { __fragmentRef: 'User:1' } } },
        selections: fragmentSelections,
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      subject.next(fragmentOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(callCount).toBe(1);

      result.extension.invalidate({ __typename: 'User', id: '1', field: 'name' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const fragmentResults = results.filter((r) => r.operation.key === 'f2');
      expect(callCount).toBe(2);
      const lastF2 = fragmentResults.at(-1)!;
      expect(lastF2.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['name'],
        value: 'Bob',
      });

      sub();
      vi.useRealTimers();
    });

    it('should not refetch unrelated queries when invalidating a specific field', async () => {
      vi.useFakeTimers();

      const callCounts = { qName: 0, qEmail: 0 };
      const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          map((op) => {
            if (op.key === 'qName') {
              callCounts.qName++;
              return {
                operation: op,
                data: {
                  user: {
                    __typename: 'User',
                    id: '1',
                    name: callCounts.qName === 1 ? 'Alice' : 'Bob',
                  },
                },
              } as OperationResult;
            }

            if (op.key === 'qEmail') {
              callCounts.qEmail++;
              return {
                operation: op,
                data: {
                  user: {
                    __typename: 'User',
                    id: '1',
                    email: callCounts.qEmail === 1 ? 'alice@example.com' : 'bob@example.com',
                  },
                },
              } as OperationResult;
            }

            return { operation: op } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const sub = pipe(subject.source, result.io, subscribe({ next: () => {} }));

      const nameQuery = makeTestOperation({
        kind: 'query',
        name: 'GetUserName',
        key: 'qName',
        selections: [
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
        ],
      });

      const emailQuery = makeTestOperation({
        kind: 'query',
        name: 'GetUserEmail',
        key: 'qEmail',
        selections: [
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
        ],
      });

      subject.next(nameQuery);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      subject.next(emailQuery);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(callCounts).toEqual({ qName: 1, qEmail: 1 });

      result.extension.invalidate({ __typename: 'User', id: '1', field: 'name' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      expect(callCounts).toEqual({ qName: 2, qEmail: 1 });

      sub();
      vi.useRealTimers();
    });

    it('should keep stale fragment data when fragment re-subscribes during invalidation refetch', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op): op is Operation & { variant: 'request' } => op.variant === 'request'),
          mergeMap((op) => {
            callCount++;

            return fromPromise(
              (async () => {
                if (callCount > 1) {
                  await new Promise((resolve) => {
                    setTimeout(resolve, 50);
                  });
                }

                return {
                  operation: op,
                  data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
                } as OperationResult;
              })(),
            );
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        key: 'q3',
        selections: [
          {
            kind: 'Field',
            name: 'user',
            type: 'User',
            selections: fragmentSelections,
          },
        ],
      });

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'UserFragment',
        key: 'f3',
        metadata: { fragment: { ref: { __fragmentRef: 'User:1' } } },
        selections: fragmentSelections,
      });

      const fragmentResubscribeOp = makeTestOperation({
        kind: 'fragment',
        name: 'UserFragment',
        key: 'f4',
        metadata: { fragment: { ref: { __fragmentRef: 'User:1' } } },
        selections: fragmentSelections,
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      subject.next(fragmentOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      result.extension.invalidate({ __typename: 'User', id: '1', field: 'name' });
      subject.next(fragmentResubscribeOp);
      await Promise.resolve();

      const resubscribeResultsBeforeRefetch = results.filter((r) => r.operation.key === 'f4');
      expect(resubscribeResultsBeforeRefetch.length).toBeGreaterThanOrEqual(1);
      expect(resubscribeResultsBeforeRefetch[0]!.data).toEqual({ __typename: 'User', id: '1', name: 'Alice' });

      await vi.runAllTimersAsync();
      await Promise.resolve();

      const resubscribeResults = results.filter((r) => r.operation.key === 'f4');
      const lastF4 = resubscribeResults.at(-1)!;
      expect(lastF4.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['name'],
        value: 'Bob',
      });

      sub();
      vi.useRealTimers();
    });

    it('should refetch query after $field invalidation', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-and-network' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          map((op) => {
            callCount++;
            return {
              operation: op,
              data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
            } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        key: 'q1',
        selections: [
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
        ],
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      // cache-and-network: 1 cache hit + 1 network = callCount 1
      expect(callCount).toBe(1);
      expect(results[0]!.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });

      result.extension.invalidate({ __typename: 'User', id: '1', $field: 'name' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      // $field invalidation should trigger a refetch
      expect(callCount).toBe(2);

      sub();
      vi.useRealTimers();
    });

    it('should refetch query after $field invalidation on a nested list field', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-and-network' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          map((op) => {
            callCount++;
            return {
              operation: op,
              data: {
                user: {
                  __typename: 'User',
                  id: '1',
                  name: 'Alice',
                  posts:
                    callCount === 1
                      ? [{ __typename: 'Post', id: '10', title: 'Old' }]
                      : [{ __typename: 'Post', id: '10', title: 'New' }],
                },
              },
            } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUserPosts',
        key: 'q1',
        selections: [
          {
            kind: 'Field',
            name: 'user',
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
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(callCount).toBe(1);

      result.extension.invalidate({ __typename: 'User', id: '1', $field: 'posts' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      expect(callCount).toBe(2);

      sub();
      vi.useRealTimers();
    });

    it('should deliver refetched data when $field invalidation replaces an entity link', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-and-network' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          map((op) => {
            callCount++;
            return {
              operation: op,
              data: {
                user: {
                  __typename: 'User',
                  id: '1',
                  favoritePost:
                    callCount === 1
                      ? { __typename: 'Post', id: '10', title: 'Old' }
                      : { __typename: 'Post', id: '20', title: 'New' },
                },
              },
            } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUserFavoritePost',
        key: 'q1',
        selections: [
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
        ],
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(callCount).toBe(1);

      result.extension.invalidate({ __typename: 'User', id: '1', $field: 'favoritePost' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      expect(callCount).toBe(2);

      let data: unknown;
      for (const r of results) {
        const patches = r.metadata?.cache?.patches;
        if (patches) {
          const root = applyPatchesMutable(data, patches);
          if (root !== undefined) data = root;
        } else if (r.data !== undefined) {
          data = r.data;
        }
      }
      expect((data as { user: { favoritePost: unknown } }).user.favoritePost).toEqual({
        __typename: 'Post',
        id: '20',
        title: 'New',
      });

      sub();
      vi.useRealTimers();
    });

    it('should refetch stale query after $field invalidation even when the cached query is partial', async () => {
      vi.useFakeTimers();

      let fullCallCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-and-network' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op): op is RequestOperation => op.variant === 'request'),
          map((op) => {
            if (op.artifact.name === 'GetUserFavoritePostPartial') {
              fullCallCount++;
              return {
                operation: op,
                data: {
                  user: {
                    __typename: 'User',
                    id: '1',
                    favoritePost: { __typename: 'Post', id: '10', title: 'Old' },
                  },
                },
              } as OperationResult;
            }
            return {
              operation: op,
              data: { user: { __typename: 'User', id: '1', favoritePost: { __typename: 'Post', id: '20' } } },
            } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const fullOp = makeTestOperation({
        kind: 'query',
        name: 'GetUserFavoritePostPartial',
        key: 'q1',
        selections: [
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
        ],
      });

      const sparseOp = makeTestOperation({
        kind: 'query',
        name: 'GetUserFavoritePostId',
        key: 'q2',
        selections: [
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
                ],
              },
            ],
          },
        ],
      });

      subject.next(fullOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(fullCallCount).toBe(1);

      // The sparse query relinks user.favoritePost to Post:20, which lacks
      // title — the full query can no longer be read from cache.
      subject.next(sparseOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(results.filter((r) => r.operation.key === 'q1').every((r) => !r.errors || r.errors.length === 0)).toBe(
        true,
      );

      result.extension.invalidate({ __typename: 'User', id: '1', $field: 'favoritePost' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      expect(fullCallCount).toBe(2);

      sub();
      vi.useRealTimers();
    });

    it('should refetch query after $field invalidation when field is inside a fragment spread', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-and-network' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          map((op) => {
            callCount++;
            return {
              operation: op,
              data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
            } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        key: 'q1',
        selections: [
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
        ],
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(callCount).toBe(1);

      result.extension.invalidate({ __typename: 'User', id: '1', $field: 'name' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      expect(callCount).toBe(2);

      sub();
      vi.useRealTimers();
    });

    describe('with retryExchange', () => {
      const GetUser: Artifact<'query'> = {
        kind: 'query',
        name: 'GetUser',
        body: '',
        selections: [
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
        ],
      };

      /** A client for a server that answers with the queued error statuses first, and with the user after that. */
      const setup = () => {
        const server = { name: 'Alice', statuses: [] as number[], requests: 0 };
        const client = new Client({
          schema: { ...schema, scalars: {} },
          exchanges: [
            retryExchange({ backoff: () => 100 }),
            cacheExchange(),
            httpExchange({
              url: '/',
              fetch: async (_, init) => {
                server.requests++;
                await Promise.resolve();
                init!.signal!.throwIfAborted();
                const status = server.statuses.shift();
                if (status) return new Response(null, { status });
                return Response.json({ data: { user: { __typename: 'User', id: '1', name: server.name } } });
              },
            }),
          ],
        });

        return { server, client };
      };

      /** Keeps the names and errors that a query shows. */
      const watch = (source: Source<OperationResult>) => {
        const shown: string[] = [];
        let state: { user: { name: string } } | null | undefined;
        const stop = pipe(
          source,
          subscribe({
            next: ({ data, errors, metadata }) => {
              if (errors && errors.length > 0) {
                shown.push(errors[0]!.message);
                return;
              }
              const patches = metadata?.cache?.patches;
              state = patches ? applyPatchesImmutable(state, patches) : (data as typeof state);
              shown.push(state!.user.name);
            },
          }),
        );
        return { shown, stop };
      };

      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it.each([
        ['succeeded after retries', [500, 500]],
        ['used up its retries', [500, 500, 500]],
        ['failed with an error that is not retried', [500, 500, 400]],
      ])('should retry a refetch of a query that %s', async (_, statuses) => {
        const { server, client } = setup();
        await client.query(GetUser, {});

        server.statuses = [...statuses];
        const query = watch(client.executeQuery(GetUser, {}, { fetchPolicy: 'cache-and-network' }));
        await vi.advanceTimersByTimeAsync(1000);
        expect(server.requests).toBe(4);

        server.name = 'Bob';
        server.statuses = [500, 500];
        query.shown.length = 0;
        client.extension('cache').invalidate({ __typename: 'User', id: '1' });
        await vi.advanceTimersByTimeAsync(1000);

        expect(new Set(query.shown)).toEqual(new Set(['Alice', 'Bob']));
        expect(query.shown.at(-1)).toBe('Bob');
        query.stop();
      });

      it('should send the same number of requests for each invalidation', async () => {
        const { server, client } = setup();
        const query = watch(client.executeQuery(GetUser, {}));
        await vi.advanceTimersByTimeAsync(1000);

        const requests: number[] = [];
        for (let i = 0; i < 4; i++) {
          server.requests = 0;
          server.statuses = [500, 500];
          client.extension('cache').invalidate({ __typename: 'User', id: '1' });
          await vi.advanceTimersByTimeAsync(1000);
          requests.push(server.requests);
        }

        expect(requests).toEqual([3, 3, 3, 3]);
        query.stop();
      });

      it.each(['cache-first', 'cache-and-network'] as const)(
        'should give up on a %s query that shows stale data after the maximum attempts',
        async (fetchPolicy) => {
          const { server, client } = setup();
          await client.query(GetUser, {});
          client.extension('cache').invalidate({ __typename: 'User', id: '1' });

          server.statuses = Array.from({ length: 50 }, () => 500);
          const query = watch(client.executeQuery(GetUser, {}, { fetchPolicy }));
          await vi.advanceTimersByTimeAsync(10_000);

          expect(query.shown.at(-1)).toBe('HTTP 500: ');
          expect(server.requests).toBeLessThan(10);
          query.stop();
        },
      );
    });
  });

  describe('stale flag handling', () => {
    it('should emit stale: true after invalidation and clear stale after refetch', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op): op is Operation & { variant: 'request' } => op.variant === 'request'),
          mergeMap((op) => {
            callCount++;
            return fromPromise(
              (async () => {
                if (callCount > 1) {
                  await new Promise((resolve) => {
                    setTimeout(resolve, 50);
                  });
                }
                return {
                  operation: op,
                  data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
                } as OperationResult;
              })(),
            );
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'StaleGetUser',
        key: 'stale-q1',
        selections: [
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
        ],
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(callCount).toBe(1);
      expect(results).toHaveLength(1);
      expect(results[0]!.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });
      expect(results[0]!.metadata?.cache?.stale).toBeFalsy();

      result.extension.invalidate({ __typename: 'User', id: '1' });
      await Promise.resolve();
      await Promise.resolve();

      const staleResult = results.find((r) => r.metadata?.cache?.stale === true);
      expect(staleResult).toBeDefined();
      expect(staleResult!.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });

      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      expect(callCount).toBe(2);

      const freshResult = results.at(-1)!;
      expect(freshResult.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['user', 'name'],
        value: 'Bob',
      });
      expect(freshResult.metadata?.cache?.stale).toBeFalsy();

      sub();
      vi.useRealTimers();
    });

    it('should emit stale: true under cache-only with data present', async () => {
      vi.useFakeTimers();

      let networkCallCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-only' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          map((op) => {
            networkCallCount++;
            return {
              operation: op,
              data: { user: { __typename: 'User', id: '1', name: 'Alice' } },
            } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const seedOp = makeTestOperation({
        kind: 'query',
        name: 'StaleCacheOnlyUser',
        key: 'stale-co-seed',
        metadata: { cache: { fetchPolicy: 'network-only' } },
        selections: [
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
        ],
      });
      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'StaleCacheOnlyUser',
        key: 'stale-co-q1',
        selections: [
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
        ],
      });

      subject.next(seedOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();
      await Promise.resolve();

      results.length = 0;

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();
      await Promise.resolve();

      const networkCountAfterInit = networkCallCount;

      const dataResults = results.filter((r) => r.data != null && (r.data as Record<string, unknown>).user != null);
      expect(dataResults.length).toBeGreaterThanOrEqual(1);

      results.length = 0;

      result.extension.invalidate({ __typename: 'User', id: '1' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const staleResult = results.find((r) => r.metadata?.cache?.stale === true);
      expect(staleResult).toBeDefined();
      expect(staleResult!.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });

      const networkCallsDuringInvalidation = networkCallCount - networkCountAfterInit;
      expect(networkCallsDuringInvalidation).toBe(0);

      sub();
      vi.useRealTimers();
    });

    it('should emit stale: true from cache then fresh data from network under cache-and-network', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-and-network' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          map((op) => {
            callCount++;
            return {
              operation: op,
              data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
            } as OperationResult;
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'StaleCNGetUser',
        key: 'stale-cn-q1',
        selections: [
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
        ],
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(callCount).toBe(1);
      expect(results.length).toBeGreaterThanOrEqual(1);

      result.extension.invalidate({ __typename: 'User', id: '1' });
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const staleResults = results.filter((r) => r.metadata?.cache?.stale === true);
      expect(staleResults.length).toBeGreaterThanOrEqual(1);
      expect(staleResults[0]!.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });

      const freshResults = results.filter(
        (r) => !r.metadata?.cache?.stale && r.data != null && (r.data as Record<string, unknown>).user != null,
      );
      expect(freshResults.length).toBeGreaterThanOrEqual(1);

      sub();
      vi.useRealTimers();
    });

    it('should carry stale flag on fragment result when entity is stale', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op): op is Operation & { variant: 'request' } => op.variant === 'request'),
          mergeMap((op) => {
            callCount++;
            return fromPromise(
              (async () => {
                if (callCount > 1) {
                  await new Promise((resolve) => {
                    setTimeout(resolve, 100);
                  });
                }
                return {
                  operation: op,
                  data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
                } as OperationResult;
              })(),
            );
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'StaleFragGetUser',
        key: 'stale-fq1',
        selections: [
          {
            kind: 'Field',
            name: 'user',
            type: 'User',
            selections: fragmentSelections,
          },
        ],
      });

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'StaleUserFragment',
        key: 'stale-f1',
        metadata: { fragment: { ref: { __fragmentRef: 'User:1' } } },
        selections: fragmentSelections,
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      subject.next(fragmentOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      const initialFragment = results.find((r) => r.operation.key === 'stale-f1');
      expect(initialFragment).toBeDefined();
      expect(initialFragment!.data).toEqual({ __typename: 'User', id: '1', name: 'Alice' });
      expect(initialFragment!.metadata?.cache?.stale).toBeFalsy();

      result.extension.invalidate({ __typename: 'User', id: '1' });
      await Promise.resolve();
      await Promise.resolve();

      const fragmentResults = results.filter((r) => r.operation.key === 'stale-f1');
      const staleFragment = fragmentResults.find((r) => r.metadata?.cache?.stale === true);
      expect(staleFragment).toBeDefined();
      expect(staleFragment!.data).toEqual({ __typename: 'User', id: '1', name: 'Alice' });

      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const finalFragments = results.filter((r) => r.operation.key === 'stale-f1');
      const freshFragment = finalFragments.at(-1)!;
      expect(freshFragment.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['name'],
        value: 'Bob',
      });
      expect(freshFragment.metadata?.cache?.stale).toBeFalsy();

      sub();
      vi.useRealTimers();
    });

    it('should clear stale flag after refetch completes and subsequent cache read is fresh', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      const exchange = cacheExchange({ fetchPolicy: 'cache-first' });
      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op): op is Operation & { variant: 'request' } => op.variant === 'request'),
          mergeMap((op) => {
            callCount++;
            return fromPromise(
              (async () => {
                if (callCount > 1) {
                  await new Promise((resolve) => {
                    setTimeout(resolve, 50);
                  });
                }
                return {
                  operation: op,
                  data: { user: { __typename: 'User', id: '1', name: callCount === 1 ? 'Alice' : 'Bob' } },
                } as OperationResult;
              })(),
            );
          }),
        );

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: client as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'StaleClearGetUser',
        key: 'stale-clear-q1',
        selections: [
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
        ],
      });

      subject.next(queryOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(callCount).toBe(1);
      expect(results).toHaveLength(1);
      expect(results[0]!.metadata?.cache?.stale).toBeFalsy();

      result.extension.invalidate({ __typename: 'User', id: '1' });
      await Promise.resolve();

      const staleEmission = results.find((r) => r.metadata?.cache?.stale === true);
      expect(staleEmission).toBeDefined();
      expect(staleEmission!.data).toEqual({ user: { __typename: 'User', id: '1', name: 'Alice' } });

      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      expect(callCount).toBe(2);

      const finalResult = results.at(-1)!;
      expect(finalResult.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['user', 'name'],
        value: 'Bob',
      });
      expect(finalResult.metadata?.cache?.stale).toBeFalsy();

      sub();
      vi.useRealTimers();
    });
  });

  describe('optimistic updates', () => {
    const userSelections = [
      {
        kind: 'Field' as const,
        name: 'user',
        type: 'User',
        selections: [
          { kind: 'Field' as const, name: '__typename', type: 'String' },
          { kind: 'Field' as const, name: 'id', type: 'ID' },
          { kind: 'Field' as const, name: 'name', type: 'String' },
        ],
      },
    ];

    const mutationSelections = [
      {
        kind: 'Field' as const,
        name: 'updateUser',
        type: 'User',
        selections: [
          { kind: 'Field' as const, name: '__typename', type: 'String' },
          { kind: 'Field' as const, name: 'id', type: 'ID' },
          { kind: 'Field' as const, name: 'name', type: 'String' },
        ],
      },
    ];

    it('should apply optimistic response to cache immediately', async () => {
      vi.useFakeTimers();

      const exchange = cacheExchange();
      const subject = makeSubject<Operation>();
      const networkResults: { resolve: (result: OperationResult) => void }[] = [];

      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          mergeMap((op) => {
            return fromPromise(
              new Promise<OperationResult>((resolve) => {
                networkResults.push({ resolve: (r) => resolve({ ...r, operation: op }) });
              }),
            );
          }),
        );

      const results: OperationResult[] = [];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        selections: userSelections,
      });

      const sub = pipe(
        subject.source,
        exchange({ forward, client: client as never }).io,
        subscribe({ next: (r) => results.push(r) }),
      );

      subject.next(queryOp);
      await Promise.resolve();

      networkResults[0]!.resolve({
        operation: queryOp,
        data: { user: { __typename: 'User', id: '1', name: 'Alice' } },
      });

      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const mutationOp = makeTestOperation({
        kind: 'mutation',
        name: 'UpdateUser',
        selections: mutationSelections,
        metadata: {
          cache: {
            optimisticResponse: { updateUser: { __typename: 'User', id: '1', name: 'Bob' } },
          },
        },
      });

      subject.next(mutationOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const latestResult = results.at(-1)!;
      expect(latestResult.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['user', 'name'],
        value: 'Bob',
      });

      networkResults[1]!.resolve({
        operation: mutationOp,
        data: { updateUser: { __typename: 'User', id: '1', name: 'Bob' } },
      });

      await vi.runAllTimersAsync();

      sub();
      vi.useRealTimers();
    });

    it('should replace optimistic data with server response on success', async () => {
      vi.useFakeTimers();

      const exchange = cacheExchange();
      const subject = makeSubject<Operation>();
      const networkResults: { resolve: (result: OperationResult) => void }[] = [];

      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          mergeMap((op) => {
            return fromPromise(
              new Promise<OperationResult>((resolve) => {
                networkResults.push({ resolve: (r) => resolve({ ...r, operation: op }) });
              }),
            );
          }),
        );

      const results: OperationResult[] = [];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        selections: userSelections,
      });

      const sub = pipe(
        subject.source,
        exchange({ forward, client: client as never }).io,
        subscribe({ next: (r) => results.push(r) }),
      );

      subject.next(queryOp);
      await Promise.resolve();

      networkResults[0]!.resolve({
        operation: queryOp,
        data: { user: { __typename: 'User', id: '1', name: 'Alice' } },
      });

      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const mutationOp = makeTestOperation({
        kind: 'mutation',
        name: 'UpdateUser',
        selections: mutationSelections,
        metadata: {
          cache: {
            optimisticResponse: { updateUser: { __typename: 'User', id: '1', name: 'Optimistic' } },
          },
        },
      });

      subject.next(mutationOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const optimisticResult = results.at(-1)!;
      expect(optimisticResult.metadata?.cache?.patches).toContainEqual({
        type: 'set',
        path: ['user', 'name'],
        value: 'Optimistic',
      });

      networkResults[1]!.resolve({
        operation: mutationOp,
        data: { updateUser: { __typename: 'User', id: '1', name: 'ServerName' } },
      });

      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const patchResults = results.filter((r) => r.metadata?.cache?.patches);
      const lastPatch = patchResults.at(-1)!;
      expect(lastPatch.metadata!.cache!.patches).toContainEqual({
        type: 'set',
        path: ['user', 'name'],
        value: 'ServerName',
      });

      sub();
      vi.useRealTimers();
    });

    it('should rollback optimistic data on error', async () => {
      vi.useFakeTimers();

      const exchange = cacheExchange();
      const subject = makeSubject<Operation>();
      const networkResults: { resolve: (result: OperationResult) => void }[] = [];

      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          filter((op) => op.variant === 'request'),
          mergeMap((op) => {
            return fromPromise(
              new Promise<OperationResult>((resolve) => {
                networkResults.push({ resolve: (r) => resolve({ ...r, operation: op }) });
              }),
            );
          }),
        );

      const results: OperationResult[] = [];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        selections: userSelections,
      });

      const sub = pipe(
        subject.source,
        exchange({ forward, client: client as never }).io,
        subscribe({ next: (r) => results.push(r) }),
      );

      subject.next(queryOp);
      await Promise.resolve();

      networkResults[0]!.resolve({
        operation: queryOp,
        data: { user: { __typename: 'User', id: '1', name: 'Alice' } },
      });

      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const mutationOp = makeTestOperation({
        kind: 'mutation',
        name: 'UpdateUser',
        selections: mutationSelections,
        metadata: {
          cache: {
            optimisticResponse: { updateUser: { __typename: 'User', id: '1', name: 'Optimistic' } },
          },
        },
      });

      subject.next(mutationOp);
      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      networkResults[1]!.resolve({
        operation: mutationOp,
        errors: [{ message: 'Server error' }] as never,
      });

      await vi.runAllTimersAsync();
      await Promise.resolve();
      await vi.runAllTimersAsync();

      const patchResults = results.filter((r) => r.metadata?.cache?.patches);
      const lastPatch = patchResults.at(-1)!;
      expect(lastPatch.metadata!.cache!.patches).toContainEqual({
        type: 'set',
        path: ['user', 'name'],
        value: 'Alice',
      });

      sub();
      vi.useRealTimers();
    });

    describe('in a client', () => {
      const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

      /** A client with a query that shows "Alice". Each mutation is answered by hand. */
      const setup = async () => {
        const answers: ((response: unknown) => void)[] = [];
        const client = new Client({
          schema: { ...schema, scalars: {} },
          exchanges: [
            cacheExchange(),
            httpExchange({
              url: '/',
              fetch: async (_, init) => {
                if ((init!.body as string).includes('GetUser')) {
                  return Response.json({ data: { user: { __typename: 'User', id: '1', name: 'Alice' } } });
                }
                const answer = Promise.withResolvers<unknown>();
                init!.signal!.addEventListener('abort', () => answer.reject(init!.signal!.reason));
                answers.push(answer.resolve);
                return (await answer.promise) as Response;
              },
            }),
          ],
        });
        let data: { user: { name: string } } | null | undefined;
        const query: Artifact<'query'> = { kind: 'query', name: 'GetUser', body: '', selections: userSelections };
        pipe(
          client.executeQuery(query, {}),
          subscribe({
            next: (result) => {
              const patches = result.metadata?.cache?.patches;
              data = patches ? applyPatchesImmutable(data, patches) : (result.data as typeof data);
            },
          }),
        );
        await flush();

        const rename = (name: string) => {
          const controller = new AbortController();
          const mutation: Artifact<'mutation'> = {
            kind: 'mutation',
            name: 'UpdateUser',
            body: '',
            selections: mutationSelections,
          };
          const optimisticResponse = { updateUser: { __typename: 'User', id: '1', name } };
          const result = client.mutation(mutation, {}, {
            signal: controller.signal,
            metadata: { cache: { optimisticResponse } },
          } as never);
          return { result, signal: controller.signal, abort: () => controller.abort() };
        };

        return { answers, rename, name: () => data?.user.name };
      };

      it('should show the previous data again when a mutation is aborted before its response', async () => {
        const { rename, name } = await setup();
        const mutation = rename('Bob');
        await flush();
        expect(name()).toBe('Bob');

        mutation.abort();

        await expect(mutation.result).rejects.toThrow('aborted');
        expect(name()).toBe('Alice');
      });

      it('should show the previous data again when a mutation is aborted while its body is read', async () => {
        const { answers, rename, name } = await setup();
        const mutation = rename('Bob');
        await flush();
        const body = Promise.withResolvers<never>();
        mutation.signal.addEventListener('abort', () => body.reject(mutation.signal.reason));
        answers[0]!({ ok: true, json: () => body.promise });
        await flush();
        expect(name()).toBe('Bob');

        mutation.abort();

        await expect(mutation.result).rejects.toThrow('aborted');
        expect(name()).toBe('Alice');
      });

      it.each([
        ['first', 0, 'Carol'],
        ['second', 1, 'Bob'],
      ])('should keep the data of the other mutation when the %s of two is aborted', async (_, index, other) => {
        const { rename, name } = await setup();
        const mutations = [rename('Bob'), rename('Carol')];
        for (const { result } of mutations) result.catch(() => {});
        await flush();

        mutations[index]!.abort();
        await flush();
        expect(name()).toBe(other);

        mutations[1 - index]!.abort();
        await flush();
        expect(name()).toBe('Alice');
      });

      it('should keep the response of a mutation that finished', async () => {
        const { answers, rename, name } = await setup();
        const mutation = rename('Bob');
        await flush();

        answers[0]!(Response.json({ data: { updateUser: { __typename: 'User', id: '1', name: 'Robert' } } }));
        await mutation.result;
        mutation.abort();
        await flush();

        expect(name()).toBe('Robert');
      });
    });

    it('should forward mutations without optimisticResponse normally', async () => {
      const forwardedOps: Operation[] = [];
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op, data: { updateUser: { __typename: 'User', id: '1', name: 'Bob' } } };
      });

      const mutationOp = makeTestOperation({
        kind: 'mutation',
        name: 'UpdateUser',
        selections: mutationSelections,
      });

      const results = await testExchange(exchange, forward, [mutationOp], client);

      expect(results).toHaveLength(1);
      expect(forwardedOps.length).toBeGreaterThan(0);
    });
  });

  describe('error handling', () => {
    it('should emit error when cache remains partial after network response', async () => {
      const exchange = cacheExchange({ fetchPolicy: 'cache-first' });

      const forward = makeTestForward((op) => ({
        operation: op,
        data: {
          user: { __typename: 'User', id: '1', name: 'Alice' },
        },
      }));

      const operation = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        selections: [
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
        ],
      });

      const results = await testExchange(exchange, forward, [operation], client);

      expect(results).toHaveLength(1);

      const errors = results[0]?.errors;
      expect(errors).toBeDefined();
      expect(errors?.length).toBeGreaterThan(0);
      expect(errors?.[0]?.message).toContain('denormalize');
    });

    const selections: Selection[] = [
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

    const failedName = {
      data: { user: { __typename: 'User', id: '1', name: null } },
      errors: [new GraphQLError('Internal error', { path: ['user', 'name'] })],
    };

    it.each(['query', 'mutation', 'subscription'] as const)(
      'should not write the data of a %s that has errors',
      async (kind) => {
        const exchange = cacheExchange();
        const forward = makeTestForward((op) =>
          op.key === 'read'
            ? { operation: op, data: { user: { __typename: 'User', id: '1', name: 'Alice' } } }
            : { operation: op, ...failedName },
        );

        const read = makeTestOperation({ kind: 'query', name: 'GetUser', key: 'read', selections });
        const failed = makeTestOperation({
          kind,
          name: 'Failed',
          key: 'failed',
          selections,
          ...(kind === 'query' && { metadata: { cache: { fetchPolicy: 'network-only' } } }),
        });
        const readAgain = makeTestOperation({ kind: 'query', name: 'GetUser', key: 'readAgain', selections });

        const results = await testExchange(exchange, forward, [read, failed, readAgain], client);

        expect(results.filter((r) => r.operation.key === 'read')).toHaveLength(1);
        expect(results.find((r) => r.operation.key === 'failed')).toMatchObject(failedName);
        expect(results.find((r) => r.operation.key === 'readAgain')!.data).toEqual({
          user: { __typename: 'User', id: '1', name: 'Alice' },
        });
      },
    );

    it('should fetch again after a first fetch that has errors', async () => {
      const forwarded: string[] = [];
      const exchange = cacheExchange();
      const forward = makeTestForward((op) => {
        forwarded.push(op.key);
        return op.key === 'first'
          ? { operation: op, ...failedName }
          : { operation: op, data: { user: { __typename: 'User', id: '1', name: 'Alice' } } };
      });

      const first = makeTestOperation({ kind: 'query', name: 'GetUser', key: 'first', selections });
      const second = makeTestOperation({ kind: 'query', name: 'GetUser', key: 'second', selections });

      const results = await testExchange(exchange, forward, [first, second], client);

      expect(forwarded).toEqual(['first', 'second']);
      expect(results.find((r) => r.operation.key === 'second')!.data).toEqual({
        user: { __typename: 'User', id: '1', name: 'Alice' },
      });
    });
  });

  describe('Query root fragment operations', () => {
    const entitySchema: SchemaMeta = {
      entities: { Entity: { keyFields: ['id'] } },
      inputs: {},
      scalars: {},
    };

    const entityClient = makeTestClient({ schema: entitySchema });

    it('should subscribe Query root fragment to cache and receive patches on mutation', async () => {
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request') {
          return { operation: op };
        }
        if ((op as RequestOperation).artifact?.kind === 'query') {
          return {
            operation: op,
            data: {
              entity: {
                __typename: 'Entity',
                id: '1',
                slug: 'test-slug',
                title: 'Original Title',
              },
            },
          };
        }
        if ((op as RequestOperation).artifact?.kind === 'mutation') {
          return {
            operation: op,
            data: {
              updateEntity: {
                __typename: 'Entity',
                id: '1',
                title: 'Updated Title',
              },
            },
          };
        }
        return { operation: op };
      });

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: entityClient as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'EntityPage_Query',
        key: 'root-frag-q1',
        selections: [
          {
            kind: 'FragmentSpread',
            name: 'Page_query',
            args: { slug: { kind: 'variable', name: 'slug' } },
            selections: [
              {
                kind: 'Field',
                name: 'entity',
                type: 'Entity',
                args: { slug: { kind: 'variable', name: 'slug' } },
                selections: [
                  { kind: 'Field', name: '__typename', type: 'String' },
                  { kind: 'Field', name: 'id', type: 'ID' },
                  { kind: 'Field', name: 'slug', type: 'String' },
                  { kind: 'Field', name: 'title', type: 'String' },
                ],
              },
            ],
          },
        ],
        variableDefs: [{ name: 'slug', type: 'String!' }],
        variables: { slug: 'test-slug' },
      });

      subject.next(queryOp);
      await Promise.resolve();

      const queryResult = results.find((r) => r.operation.key === 'root-frag-q1');
      expect(queryResult).toBeDefined();
      expect((queryResult!.data as Record<string, unknown>).__fragmentRef).toBe('__root');

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'Page_query',
        key: 'root-frag-f1',
        metadata: { fragment: { ref: queryResult!.data } },
        selections: [
          {
            kind: 'Field',
            name: 'entity',
            type: 'Entity',
            args: { slug: { kind: 'variable', name: 'slug' } },
            selections: [
              { kind: 'Field', name: '__typename', type: 'String' },
              { kind: 'Field', name: 'id', type: 'ID' },
              { kind: 'Field', name: 'slug', type: 'String' },
              { kind: 'Field', name: 'title', type: 'String' },
            ],
          },
        ],
      });

      subject.next(fragmentOp);
      await Promise.resolve();

      const fragmentResult = results.find((r) => r.operation.key === 'root-frag-f1');
      expect(fragmentResult).toBeDefined();

      const mutationOp = makeTestOperation({
        kind: 'mutation',
        name: 'UpdateEntity',
        key: 'root-frag-m1',
        selections: [
          {
            kind: 'Field',
            name: 'updateEntity',
            type: 'Entity',
            selections: [
              { kind: 'Field', name: '__typename', type: 'String' },
              { kind: 'Field', name: 'id', type: 'ID' },
              { kind: 'Field', name: 'title', type: 'String' },
            ],
          },
        ],
      });

      subject.next(mutationOp);
      await Promise.resolve();

      const fragmentResults = results.filter((r) => r.operation.key === 'root-frag-f1');
      expect(fragmentResults.length).toBeGreaterThanOrEqual(2);

      const patchResult = fragmentResults.find((r) => r.metadata?.cache?.patches);
      expect(patchResult).toBeDefined();
      expect(patchResult!.metadata!.cache!.patches).toContainEqual({
        type: 'set',
        path: ['entity', 'title'],
        value: 'Updated Title',
      });

      sub();
    });

    it('should subscribe Query root fragment without fragment args to cache and receive patches on mutation', async () => {
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request') {
          return { operation: op };
        }
        if ((op as RequestOperation).artifact?.kind === 'query') {
          return {
            operation: op,
            data: {
              entity: {
                __typename: 'Entity',
                id: '1',
                slug: 'test-slug',
                title: 'Original Title',
              },
            },
          };
        }
        if ((op as RequestOperation).artifact?.kind === 'mutation') {
          return {
            operation: op,
            data: {
              updateEntity: {
                __typename: 'Entity',
                id: '1',
                title: 'Updated Title',
              },
            },
          };
        }
        return { operation: op };
      });

      const subject = makeSubject<Operation>();
      const result = exchange({ forward, client: entityClient as never });
      const results: OperationResult[] = [];

      const sub = pipe(subject.source, result.io, subscribe({ next: (r) => results.push(r) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'EntityPage_Query',
        key: 'root-no-frag-args-q1',
        selections: [
          {
            kind: 'FragmentSpread',
            name: 'Page_query',
            selections: [
              {
                kind: 'Field',
                name: 'entity',
                type: 'Entity',
                args: { slug: { kind: 'variable', name: 'slug' } },
                selections: [
                  { kind: 'Field', name: '__typename', type: 'String' },
                  { kind: 'Field', name: 'id', type: 'ID' },
                  { kind: 'Field', name: 'slug', type: 'String' },
                  { kind: 'Field', name: 'title', type: 'String' },
                ],
              },
            ],
          },
        ],
        variableDefs: [{ name: 'slug', type: 'String!' }],
        variables: { slug: 'test-slug' },
      });

      subject.next(queryOp);
      await Promise.resolve();

      const queryResult = results.find((r) => r.operation.key === 'root-no-frag-args-q1');
      expect(queryResult).toBeDefined();
      expect((queryResult!.data as Record<string, unknown>).__fragmentRef).toBe('__root');

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'Page_query',
        key: 'root-no-frag-args-f1',
        metadata: { fragment: { ref: queryResult!.data } },
        selections: [
          {
            kind: 'Field',
            name: 'entity',
            type: 'Entity',
            args: { slug: { kind: 'variable', name: 'slug' } },
            selections: [
              { kind: 'Field', name: '__typename', type: 'String' },
              { kind: 'Field', name: 'id', type: 'ID' },
              { kind: 'Field', name: 'slug', type: 'String' },
              { kind: 'Field', name: 'title', type: 'String' },
            ],
          },
        ],
      });

      subject.next(fragmentOp);
      await Promise.resolve();

      const fragmentResult = results.find((r) => r.operation.key === 'root-no-frag-args-f1');
      expect(fragmentResult).toBeDefined();
      expect(fragmentResult!.data as Record<string, unknown>).toEqual({
        entity: {
          __typename: 'Entity',
          id: '1',
          slug: 'test-slug',
          title: 'Original Title',
        },
      });

      const mutationOp = makeTestOperation({
        kind: 'mutation',
        name: 'UpdateEntity',
        key: 'root-no-frag-args-m1',
        selections: [
          {
            kind: 'Field',
            name: 'updateEntity',
            type: 'Entity',
            selections: [
              { kind: 'Field', name: '__typename', type: 'String' },
              { kind: 'Field', name: 'id', type: 'ID' },
              { kind: 'Field', name: 'title', type: 'String' },
            ],
          },
        ],
      });

      subject.next(mutationOp);
      await Promise.resolve();

      const fragmentResults = results.filter((r) => r.operation.key === 'root-no-frag-args-f1');
      expect(fragmentResults.length).toBeGreaterThanOrEqual(2);

      const patchResult = fragmentResults.find((r) => r.metadata?.cache?.patches);
      expect(patchResult).toBeDefined();
      expect(patchResult!.metadata!.cache!.patches).toContainEqual({
        type: 'set',
        path: ['entity', 'title'],
        value: 'Updated Title',
      });

      sub();
    });
  });

  describe('synchronous fragment emission', () => {
    it('should emit entity fragment data synchronously when entity exists in cache', async () => {
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request') return { operation: op };
        if ((op as RequestOperation).artifact?.kind === 'query') {
          return {
            operation: op,
            data: { user: { __typename: 'User', id: '1', name: 'Alice' } },
          };
        }
        return { operation: op };
      });

      const subject = makeSubject<Operation>();
      const results: OperationResult[] = [];

      const exchangeResult = exchange({ forward, client: client as never });

      const unsub = pipe(subject.source, exchangeResult.io, subscribe({ next: (result) => results.push(result) }));

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        key: 'query-1',
        selections: [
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
        ],
      });

      subject.next(queryOp);
      await Promise.resolve();

      const fragmentRef = { __fragmentRef: 'User:1' };
      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'UserFragment',
        key: 'fragment-1',
        metadata: { fragment: { ref: fragmentRef } },
        selections: [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'Field', name: 'name', type: 'String' },
        ],
      });

      const resultCountBefore = results.length;
      subject.next(fragmentOp);

      const fragmentResult = results.find((r) => r.operation.key === 'fragment-1');
      expect(fragmentResult).toBeDefined();
      expect(results.length).toBeGreaterThan(resultCountBefore);
      expect(fragmentResult!.data).toEqual({
        __typename: 'User',
        id: '1',
        name: 'Alice',
      });

      unsub();
    });

    it('should emit entity fragment data synchronously via peek through Client-like pipeline', async () => {
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request') return { operation: op };
        if ((op as RequestOperation).artifact?.kind === 'query') {
          return {
            operation: op,
            data: { user: { __typename: 'User', id: '1', name: 'Alice' } },
          };
        }
        return { operation: op };
      });

      const operations$ = makeSubject<Operation>();
      const exchangeResult = exchange({ forward, client: client as never });
      const results$ = pipe(operations$.source, share(), exchangeResult.io, share());

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUser',
        key: 'query-peek-1',
        selections: [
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
        ],
      });

      const queryResults: OperationResult[] = [];
      const queryUnsub = pipe(
        results$,
        initialize(() => operations$.next(queryOp)),
        filter((r: OperationResult) => r.operation.key === 'query-peek-1'),
        subscribe({ next: (result: OperationResult) => queryResults.push(result) }),
      );

      await Promise.resolve();
      expect(queryResults.length).toBeGreaterThan(0);

      const fragmentRef = { __fragmentRef: 'User:1' };
      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'UserFragment',
        key: 'fragment-peek-1',
        metadata: { fragment: { ref: fragmentRef } },
        selections: [
          { kind: 'Field', name: '__typename', type: 'String' },
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'Field', name: 'name', type: 'String' },
        ],
      });

      const fragmentSource = pipe(
        results$,
        initialize(() => operations$.next(fragmentOp)),
        filter((r: OperationResult) => r.operation.key === 'fragment-peek-1'),
        finalize(() => operations$.next({ variant: 'teardown', key: 'fragment-peek-1', metadata: {} })),
        share(),
      );

      const result = pipe(fragmentSource, peek);

      expect(result).toBeDefined();
      expect(result.data).toEqual({
        __typename: 'User',
        id: '1',
        name: 'Alice',
      });

      queryUnsub();
    });

    it('should emit Query root fragment data synchronously via peek', async () => {
      const entitySchema: SchemaMeta = {
        entities: { Entity: { keyFields: ['id'] } },
        inputs: {},
        scalars: {},
      };

      const entityClient = makeTestClient({ schema: entitySchema });
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request') return { operation: op };
        if ((op as RequestOperation).artifact?.kind === 'query') {
          return {
            operation: op,
            data: {
              entity: { __typename: 'Entity', id: '1', title: 'Hello' },
            },
          };
        }
        return { operation: op };
      });

      const operations$ = makeSubject<Operation>();
      const exchangeResult = exchange({ forward, client: entityClient as never });
      const results$ = pipe(operations$.source, share(), exchangeResult.io, share());

      const fragmentSelections = [
        {
          kind: 'Field' as const,
          name: 'entity',
          type: 'Entity',
          selections: [
            { kind: 'Field' as const, name: '__typename', type: 'String' },
            { kind: 'Field' as const, name: 'id', type: 'ID' },
            { kind: 'Field' as const, name: 'title', type: 'String' },
          ],
        },
      ];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'Page_Query',
        key: 'root-sync-q1',
        selections: [
          {
            kind: 'FragmentSpread',
            name: 'Page_fragment',
            selections: fragmentSelections,
          },
        ],
      });

      const queryResults: OperationResult[] = [];
      const queryUnsub = pipe(
        results$,
        initialize(() => operations$.next(queryOp)),
        filter((r: OperationResult) => r.operation.key === 'root-sync-q1'),
        subscribe({ next: (result: OperationResult) => queryResults.push(result) }),
      );

      await Promise.resolve();
      expect(queryResults.length).toBeGreaterThan(0);

      const queryData = queryResults[0]!.data as Record<string, unknown>;
      expect(queryData.__fragmentRef).toBe('__root');

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'Page_fragment',
        key: 'root-sync-f1',
        metadata: { fragment: { ref: queryData } },
        selections: fragmentSelections,
      });

      const fragmentSource = pipe(
        results$,
        initialize(() => operations$.next(fragmentOp)),
        filter((r: OperationResult) => r.operation.key === 'root-sync-f1'),
        finalize(() => operations$.next({ variant: 'teardown', key: 'root-sync-f1', metadata: {} })),
        share(),
      );

      const result = pipe(fragmentSource, peek);

      expect(result).toBeDefined();
      expect((result.data as Record<string, unknown>).entity).toEqual({
        __typename: 'Entity',
        id: '1',
        title: 'Hello',
      });

      queryUnsub();
    });

    it('should detect partial and refetch when __root is partially populated by a different query with root fragment spread', async () => {
      const entitySchema: SchemaMeta = {
        entities: { Widget: { keyFields: ['id'] }, User: { keyFields: ['id'] } },
        inputs: {},
        scalars: {},
      };

      const entityClient = makeTestClient({ schema: entitySchema });
      const exchange = cacheExchange();

      const dashboardResponse$ = makeSubject<OperationResult>();

      const forward: ExchangeIO = (ops$) =>
        pipe(
          ops$,
          mergeMap((op): Source<OperationResult> => {
            if (op.variant !== 'request') return fromValue({ operation: op });
            const reqOp = op as RequestOperation;
            if (reqOp.artifact?.kind === 'query' && reqOp.artifact.name === 'Layout_Query') {
              return fromValue({
                operation: op,
                data: {
                  me: { __typename: 'User', id: '1' },
                  impersonation: null,
                  notes: [{ __typename: 'Note', id: 'n1' }],
                },
              });
            }
            if (reqOp.artifact?.kind === 'query' && reqOp.artifact.name === 'DashboardSlugPage_Query') {
              return dashboardResponse$.source;
            }
            return fromValue({ operation: op });
          }),
        );

      const operations$ = makeSubject<Operation>();
      const exchangeResult = exchange({ forward, client: entityClient as never });
      const results$ = pipe(operations$.source, share(), exchangeResult.io, share());

      // Step 1: Execute layout query (populates __root with me, impersonation, notes)
      const layoutOp = makeTestOperation({
        kind: 'query',
        name: 'Layout_Query',
        key: 'layout-q1',
        selections: [
          {
            kind: 'Field' as const,
            name: 'me',
            type: 'User',
            nullable: true as const,
            selections: [{ kind: 'Field' as const, name: 'id', type: 'ID' }],
          },
          { kind: 'Field' as const, name: 'impersonation', type: 'Impersonation', nullable: true as const },
          {
            kind: 'Field' as const,
            name: 'notes',
            type: 'Note',
            array: true as const,
            selections: [{ kind: 'Field' as const, name: 'id', type: 'ID' }],
          },
        ],
      });

      const layoutResults: OperationResult[] = [];
      pipe(
        results$,
        initialize(() => operations$.next(layoutOp)),
        filter((r: OperationResult) => r.operation.key === 'layout-q1'),
        subscribe({ next: (result: OperationResult) => layoutResults.push(result) }),
      );
      await Promise.resolve();
      expect(layoutResults.length).toBeGreaterThan(0);

      // Step 2: Execute dashboard query (has root-level fragment spread for widgets)
      // The cache has `me` from layout but NOT `widgets` from the fragment spread.
      const fragmentSelections = [
        {
          kind: 'Field' as const,
          name: 'widgets',
          type: 'Widget',
          array: true as const,
          selections: [
            { kind: 'Field' as const, name: 'id', type: 'ID' },
            { kind: 'Field' as const, name: 'name', type: 'String' },
            { kind: 'Field' as const, name: 'data', type: 'JSON' },
            { kind: 'Field' as const, name: 'order', type: 'String' },
          ],
        },
      ];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'DashboardSlugPage_Query',
        key: 'root-mixed-q1',
        selections: [
          {
            kind: 'Field' as const,
            name: 'me',
            type: 'User',
            nullable: true as const,
            selections: [{ kind: 'Field' as const, name: 'id', type: 'ID' }],
          },
          {
            kind: 'FragmentSpread' as const,
            name: 'WidgetGroup_query',
            selections: fragmentSelections as never,
          },
        ],
      });

      const queryResults: OperationResult[] = [];
      const queryUnsub = pipe(
        results$,
        initialize(() => operations$.next(queryOp)),
        filter((r: OperationResult) => r.operation.key === 'root-mixed-q1'),
        subscribe({ next: (result: OperationResult) => queryResults.push(result) }),
      );
      await Promise.resolve();

      // Step 3: Cache correctly detects partial (fragment's `widgets` missing from __root)
      // so no synchronous cache emission occurs — the query is forwarded to network.
      expect(queryResults.length).toBe(0);

      // Step 4: Network response arrives with full data
      dashboardResponse$.next({
        operation: queryOp,
        data: {
          me: { __typename: 'User', id: '1' },
          widgets: [
            { __typename: 'Widget', id: 'w1', name: 'Widget 1', data: '{}', order: 'a0' },
            { __typename: 'Widget', id: 'w2', name: 'Widget 2', data: '{}', order: 'a1' },
          ],
        },
      });
      await Promise.resolve();

      // Step 5: Cache writes the response and emits data with fragment masking
      expect(queryResults.length).toBeGreaterThan(0);

      const queryData = queryResults[0]!.data as Record<string, unknown>;
      expect(queryData.__fragmentRef).toBe('__root');

      // Step 6: Fragment read via peek now finds widgets in __root
      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'WidgetGroup_query',
        key: 'root-mixed-f1',
        metadata: { fragment: { ref: queryData } },
        selections: fragmentSelections as never,
      });

      const fragmentSource = pipe(
        results$,
        initialize(() => operations$.next(fragmentOp)),
        filter((r: OperationResult) => r.operation.key === 'root-mixed-f1'),
        finalize(() => operations$.next({ variant: 'teardown', key: 'root-mixed-f1', metadata: {} })),
        share(),
      );

      const result = pipe(fragmentSource, peek);

      expect(result).toBeDefined();
      expect(result.data).toBeDefined();
      expect((result.data as Record<string, unknown>).widgets).toEqual([
        { id: 'w1', name: 'Widget 1', data: '{}', order: 'a0' },
        { id: 'w2', name: 'Widget 2', data: '{}', order: 'a1' },
      ]);

      queryUnsub();
    });

    it('should emit Query root fragment with args data synchronously via peek', async () => {
      const entitySchema: SchemaMeta = {
        entities: { Entity: { keyFields: ['id'] } },
        inputs: {},
        scalars: {},
      };

      const entityClient = makeTestClient({ schema: entitySchema });
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request') return { operation: op };
        if ((op as RequestOperation).artifact?.kind === 'query') {
          return {
            operation: op,
            data: {
              entity: { __typename: 'Entity', id: '1', slug: 'test-slug', title: 'Hello' },
            },
          };
        }
        return { operation: op };
      });

      const operations$ = makeSubject<Operation>();
      const exchangeResult = exchange({ forward, client: entityClient as never });
      const results$ = pipe(operations$.source, share(), exchangeResult.io, share());

      const fragmentSelections = [
        {
          kind: 'Field' as const,
          name: 'entity',
          type: 'Entity',
          args: { slug: { kind: 'variable' as const, name: 'slug' } },
          selections: [
            { kind: 'Field' as const, name: '__typename', type: 'String' },
            { kind: 'Field' as const, name: 'id', type: 'ID' },
            { kind: 'Field' as const, name: 'slug', type: 'String' },
            { kind: 'Field' as const, name: 'title', type: 'String' },
          ],
        },
      ];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'EntityPage_Query',
        key: 'root-args-sync-q1',
        selections: [
          {
            kind: 'FragmentSpread',
            name: 'Page_query',
            args: { slug: { kind: 'variable', name: 'slug' } },
            selections: fragmentSelections,
          },
        ],
        variableDefs: [{ name: 'slug', type: 'String!' }],
        variables: { slug: 'test-slug' },
      });

      const queryResults: OperationResult[] = [];
      const queryUnsub = pipe(
        results$,
        initialize(() => operations$.next(queryOp)),
        filter((r: OperationResult) => r.operation.key === 'root-args-sync-q1'),
        subscribe({ next: (result: OperationResult) => queryResults.push(result) }),
      );

      await Promise.resolve();
      expect(queryResults.length).toBeGreaterThan(0);

      const queryData = queryResults[0]!.data as Record<string, unknown>;
      expect(queryData.__fragmentRef).toBe('__root');

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'Page_query',
        key: 'root-args-sync-f1',
        metadata: { fragment: { ref: queryData } },
        selections: fragmentSelections,
      });

      const fragmentSource = pipe(
        results$,
        initialize(() => operations$.next(fragmentOp)),
        filter((r: OperationResult) => r.operation.key === 'root-args-sync-f1'),
        finalize(() => operations$.next({ variant: 'teardown', key: 'root-args-sync-f1', metadata: {} })),
        share(),
      );

      const result = pipe(fragmentSource, peek);

      expect(result).toBeDefined();
      expect((result.data as Record<string, unknown>).entity).toEqual({
        __typename: 'Entity',
        id: '1',
        slug: 'test-slug',
        title: 'Hello',
      });

      queryUnsub();
    });

    it('should emit entity fragment data synchronously via peek on real Client', async () => {
      const mockHttpExchange = (): Exchange => {
        return () => ({
          name: 'mock-http',
          io: (ops$) =>
            pipe(
              ops$,
              filter((op) => op.variant === 'request'),
              map((op) => ({
                operation: op,
                data: { user: { __typename: 'User', id: '1', name: 'Alice' } },
              })),
            ),
        });
      };

      const realClient = new Client({
        schema,
        scalars: {},
        exchanges: [cacheExchange(), mockHttpExchange()],
      });

      const queryArtifact = {
        kind: 'query' as const,
        name: 'GetUser',
        body: '',
        selections: [
          {
            kind: 'Field' as const,
            name: 'user',
            type: 'User',
            selections: [
              { kind: 'Field' as const, name: '__typename', type: 'String' },
              { kind: 'Field' as const, name: 'id', type: 'ID' },
              { kind: 'Field' as const, name: 'name', type: 'String' },
            ],
          },
        ],
      } as Artifact<'query'>;

      const queryResults: OperationResult[] = [];
      const querySub = pipe(
        realClient.executeQuery(queryArtifact, {} as never),
        subscribe({ next: (r: OperationResult) => queryResults.push(r) }),
      );

      await Promise.resolve();
      expect(queryResults.length).toBeGreaterThan(0);

      const fragmentArtifact = {
        kind: 'fragment' as const,
        name: 'UserFragment',
        body: '',
        selections: [
          { kind: 'Field' as const, name: '__typename', type: 'String' },
          { kind: 'Field' as const, name: 'id', type: 'ID' },
          { kind: 'Field' as const, name: 'name', type: 'String' },
        ],
      } as Artifact<'fragment'>;

      const fragmentRef = { __fragmentRef: 'User:1' } as unknown as FragmentRefs<string>;

      const result = pipe(realClient.executeFragment(fragmentArtifact, fragmentRef), peek);

      expect(result).toBeDefined();
      expect(result.data).toEqual({
        __typename: 'User',
        id: '1',
        name: 'Alice',
      });

      querySub();
    });

    it('should emit Query root fragment data synchronously via peek on real Client', async () => {
      const entitySchema: SchemaMeta = {
        entities: { Entity: { keyFields: ['id'] } },
        inputs: {},
        scalars: {},
      };

      const mockHttpExchange = (): Exchange => {
        return () => ({
          name: 'mock-http',
          io: (ops$) =>
            pipe(
              ops$,
              filter((op) => op.variant === 'request'),
              map((op) => ({
                operation: op,
                data: {
                  entity: { __typename: 'Entity', id: '1', slug: 'test', title: 'Hello' },
                },
              })),
            ),
        });
      };

      const realClient = new Client({
        schema: entitySchema,
        scalars: {},
        exchanges: [cacheExchange(), mockHttpExchange()],
      });

      const fragmentSelections = [
        {
          kind: 'Field' as const,
          name: 'entity',
          type: 'Entity',
          args: { slug: { kind: 'variable' as const, name: 'slug' } },
          selections: [
            { kind: 'Field' as const, name: '__typename', type: 'String' },
            { kind: 'Field' as const, name: 'id', type: 'ID' },
            { kind: 'Field' as const, name: 'slug', type: 'String' },
            { kind: 'Field' as const, name: 'title', type: 'String' },
          ],
        },
      ];

      const queryArtifact = {
        kind: 'query' as const,
        name: 'EntityPage_Query',
        body: '',
        variableDefs: [{ name: 'slug', type: 'String!' }],
        selections: [
          {
            kind: 'FragmentSpread' as const,
            name: 'Page_query',
            args: { slug: { kind: 'variable' as const, name: 'slug' } },
            selections: fragmentSelections,
          },
        ],
      } as Artifact<'query'>;

      const queryResults: OperationResult[] = [];
      const querySub = pipe(
        realClient.executeQuery(queryArtifact, { slug: 'test' } as never),
        subscribe({ next: (r: OperationResult) => queryResults.push(r) }),
      );

      await Promise.resolve();
      expect(queryResults.length).toBeGreaterThan(0);

      const queryData = queryResults[0]!.data as Record<string, unknown>;
      expect(queryData.__fragmentRef).toBe('__root');

      const fragmentArtifact = {
        kind: 'fragment' as const,
        name: 'Page_query',
        body: '',
        selections: fragmentSelections,
      } as Artifact<'fragment'>;

      const result = pipe(
        realClient.executeFragment(fragmentArtifact, queryData as unknown as FragmentRefs<string>),
        peek,
      );

      expect(result).toBeDefined();
      expect((result.data as Record<string, unknown>).entity).toEqual({
        __typename: 'Entity',
        id: '1',
        slug: 'test',
        title: 'Hello',
      });

      querySub();
    });

    it('should emit fragment array data synchronously via peek', async () => {
      const exchange = cacheExchange();

      const forward = makeTestForward((op) => {
        if (op.variant !== 'request') return { operation: op };
        if ((op as RequestOperation).artifact?.kind === 'query') {
          return {
            operation: op,
            data: {
              users: [
                { __typename: 'User', id: '1', name: 'Alice' },
                { __typename: 'User', id: '2', name: 'Bob' },
              ],
            },
          };
        }
        return { operation: op };
      });

      const operations$ = makeSubject<Operation>();
      const exchangeResult = exchange({ forward, client: client as never });
      const results$ = pipe(operations$.source, share(), exchangeResult.io, share());

      const fragmentSelections = [
        { kind: 'Field' as const, name: '__typename', type: 'String' },
        { kind: 'Field' as const, name: 'id', type: 'ID' },
        { kind: 'Field' as const, name: 'name', type: 'String' },
      ];

      const queryOp = makeTestOperation({
        kind: 'query',
        name: 'GetUsers',
        key: 'arr-sync-q1',
        selections: [
          {
            kind: 'Field',
            name: 'users',
            type: '[User]',
            selections: [
              ...fragmentSelections,
              { kind: 'FragmentSpread', name: 'UserFragment', selections: fragmentSelections },
            ],
          },
        ],
      });

      const queryResults: OperationResult[] = [];
      const queryUnsub = pipe(
        results$,
        initialize(() => operations$.next(queryOp)),
        filter((r: OperationResult) => r.operation.key === 'arr-sync-q1'),
        subscribe({ next: (result: OperationResult) => queryResults.push(result) }),
      );

      await Promise.resolve();
      expect(queryResults.length).toBeGreaterThan(0);

      const usersData = (queryResults[0]!.data as Record<string, unknown>).users as Record<string, unknown>[];
      const fragmentRefs = usersData.map((u) => ({ __fragmentRef: `User:${String(u.id)}` }));

      const fragmentOp = makeTestOperation({
        kind: 'fragment',
        name: 'UserFragment',
        key: 'arr-sync-f1',
        metadata: { fragment: { ref: fragmentRefs } },
        selections: fragmentSelections,
      });

      const fragmentSource = pipe(
        results$,
        initialize(() => operations$.next(fragmentOp)),
        filter((r: OperationResult) => r.operation.key === 'arr-sync-f1'),
        finalize(() => operations$.next({ variant: 'teardown', key: 'arr-sync-f1', metadata: {} })),
        share(),
      );

      const result = pipe(fragmentSource, peek);

      expect(result).toBeDefined();
      expect(result.data).toEqual([
        { __typename: 'User', id: '1', name: 'Alice' },
        { __typename: 'User', id: '2', name: 'Bob' },
      ]);

      queryUnsub();
    });
  });

  describe('fragment on an object without a key', () => {
    it('should answer with the new data after a mutation changes the object', async () => {
      const colorFields: Selection[] = [{ kind: 'Field', name: 'color', type: 'String' }];
      const selections: Selection[] = [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'theme',
              type: 'Theme',
              selections: [{ kind: 'FragmentSpread', name: 'ThemeColor', selections: colorFields }],
            },
          ],
        },
      ];
      const query: Artifact<'query'> = { kind: 'query', name: 'GetUser', body: '', selections };
      const mutation: Artifact<'mutation'> = { kind: 'mutation', name: 'SetTheme', body: '', selections };
      const fragment: Artifact<'fragment'> = {
        kind: 'fragment',
        name: 'ThemeColor',
        body: '',
        selections: colorFields,
      };

      const http: Exchange = () => ({
        name: 'http',
        io: (ops$) =>
          pipe(
            ops$,
            filter((op): op is RequestOperation => op.variant === 'request'),
            map((op) => ({
              operation: op,
              data: {
                user: {
                  __typename: 'User',
                  id: '1',
                  theme: { color: op.artifact.kind === 'mutation' ? 'blue' : 'red' },
                },
              },
              errors: [],
            })),
          ),
      });
      const client = new Client({ schema, scalars: {}, exchanges: [cacheExchange(), http] });

      let data: unknown;
      pipe(
        client.executeQuery(query, {}),
        subscribe({
          next: (result) => {
            const patches = result.metadata?.cache?.patches;
            data = patches ? applyPatchesImmutable(data, patches) : result.data;
          },
        }),
      );

      const readColor = (): unknown => {
        const ref = (data as { user: { theme: FragmentRefs<string> } }).user.theme;
        let color: unknown = 'no answer';
        pipe(
          client.executeFragment(fragment, ref),
          subscribe({
            next: (result) => {
              color = result.data;
            },
          }),
        )();
        return color;
      };

      await vi.waitFor(() => expect(readColor()).toEqual({ color: 'red' }));

      await client.mutation(mutation, {});

      expect(readColor()).toEqual({ color: 'blue' });
    });
  });

  describe('full reads while patches wait', () => {
    const key: Selection[] = ['__typename', 'id'].map((name) => ({ kind: 'Field', name, type: 'String' }));
    const users = (...selections: Selection[]): Selection => ({
      kind: 'Field',
      name: 'users',
      type: 'User',
      array: true,
      selections: [...key, ...selections],
    });
    const posts: Selection = { kind: 'Field', name: 'posts', type: 'Post', array: true, selections: key };
    const list = (__typename: string, ...ids: string[]) => ids.map((id) => ({ __typename, id }));

    /** A client whose server only answers when it is told to. */
    const createServer = () => {
      const { source, next } = makeSubject<OperationResult>();
      const requests = new Map<string, Operation>();
      const server: Exchange = () => ({
        name: 'server',
        io: (ops$) => {
          pipe(
            ops$,
            subscribe({
              next: (operation) => {
                if (operation.variant === 'request') requests.set(operation.artifact.name, operation);
              },
            }),
          );
          return source;
        },
      });
      const testClient = new Client({ schema, scalars: {}, exchanges: [cacheExchange(), server] });

      return {
        testClient,
        answer: (name: string, data: unknown) => next({ operation: requests.get(name)!, data, errors: [] }),
        write: (selections: Selection[], data: unknown) =>
          next({ operation: makeTestOperation({ kind: 'mutation', name: 'Write', selections }), data, errors: [] }),
      };
    };

    const query = (name: string, ...selections: Selection[]): Artifact<'query'> => ({
      kind: 'query',
      name,
      body: '',
      selections,
    });

    const watch = (source: Source<OperationResult>, onResult?: () => void) => {
      const watched: { data: unknown } = { data: undefined };
      pipe(
        source,
        subscribe({
          next: ({ data, metadata }) => {
            const patches = metadata?.cache?.patches;
            watched.data = patches ? applyPatchesImmutable(watched.data, patches) : data;
            onResult?.();
          },
        }),
      );
      return watched;
    };

    it('should not apply a change twice to a query whose first result arrives after a callback threw', async () => {
      const { testClient, answer, write } = createServer();
      let failing = false;
      watch(testClient.executeQuery(query('First', users()), {}), () => {
        if (failing) throw new Error('callback');
      });
      const second = watch(testClient.executeQuery(query('Second', users()), {}));
      await Promise.resolve();
      answer('First', { users: list('User', '1') });

      failing = true;
      expect(() => write([users()], { users: list('User', '1', '2') })).toThrow('callback');
      failing = false;
      answer('Second', { users: list('User', '1', '2') });
      write([users()], { users: list('User', '1', '2', '3') });

      expect(second.data).toEqual({ users: list('User', '1', '2', '3') });
    });

    it('should not apply a change twice to a query whose first result arrives in a callback of another query', async () => {
      const { testClient, answer, write } = createServer();
      let answered = true;
      watch(testClient.executeQuery(query('First', users()), {}), () => {
        if (answered) return;
        answered = true;
        answer('Second', { users: list('User', '1', '2') });
      });
      const second = watch(testClient.executeQuery(query('Second', users()), {}));
      await Promise.resolve();
      answer('First', { users: list('User', '1') });

      answered = false;
      write([users()], { users: list('User', '1', '2') });

      expect(second.data).toEqual({ users: list('User', '1', '2') });
    });

    it('should keep a fragment list up to date that a callback invalidates before it gets its missing item', async () => {
      const { testClient, write } = createServer();
      const user = (id: string, ...postIds: string[]) => ({ __typename: 'User', id, posts: list('Post', ...postIds) });
      const fragment: Artifact<'fragment'> = {
        kind: 'fragment',
        name: 'UserPosts',
        body: '',
        selections: [...key, posts],
      };
      const refs = (...ids: string[]) =>
        ids.map((id) => ({ __fragmentRef: `User:${id}` })) as unknown as FragmentRefs<'UserPosts'>[];
      let invalidated = true;
      watch(testClient.executeFragment(fragment, refs('2')), () => {
        if (invalidated) return;
        invalidated = true;
        testClient.extension('cache').invalidate({ __typename: 'User', id: '1' });
      });
      write([users(posts)], { users: [user('1', '1')] });
      const items = watch(testClient.executeFragment(fragment, refs('1', '2')));
      await Promise.resolve();
      expect(items.data).toBeNull();

      invalidated = false;
      write([users(posts)], { users: [user('1', '1'), user('2', '1')] });
      expect(items.data).toEqual([user('1', '1'), user('2', '1')]);
      write([users(posts)], { users: [user('1', '1'), user('2', '1', '3')] });

      expect(items.data).toEqual([user('1', '1'), user('2', '1', '3')]);
    });

    it('should not apply a change twice to a fragment list if a callback invalidates one of its items', async () => {
      const { testClient, answer, write } = createServer();
      const user = (id: string, ...postIds: string[]) => ({ __typename: 'User', id, posts: list('Post', ...postIds) });
      const fragment = [...key, posts];
      const spread: Selection = { kind: 'FragmentSpread', name: 'UserPosts', selections: fragment };
      const parent = watch(testClient.executeQuery(query('Users', users(spread)), {}));
      await Promise.resolve();
      answer('Users', { users: [user('1', '1'), user('2', '1')] });

      let invalidated = true;
      watch(testClient.executeQuery(query('Other', users(posts)), {}), () => {
        if (invalidated) return;
        invalidated = true;
        testClient.extension('cache').invalidate({ __typename: 'User', id: '1' });
      });
      const items = watch(
        testClient.executeFragment(
          { kind: 'fragment', name: 'UserPosts', body: '', selections: fragment },
          (parent.data as { users: FragmentRefs<'UserPosts'>[] }).users,
        ),
      );
      await Promise.resolve();

      invalidated = false;
      write([users(posts)], { users: [user('1', '1', '2'), user('2', '1', '2')] });

      expect(items.data).toEqual([user('1', '1', '2'), user('2', '1', '2')]);
    });
  });

  describe('optimistic update of an object without a key', () => {
    it('should show the previous data again after the mutation fails', async () => {
      const selections: Selection[] = [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'theme',
              type: 'Theme',
              selections: [{ kind: 'Field', name: 'color', type: 'String' }],
            },
          ],
        },
      ];
      const query: Artifact<'query'> = { kind: 'query', name: 'GetUser', body: '', selections };
      const mutation: Artifact<'mutation'> = { kind: 'mutation', name: 'SetTheme', body: '', selections };
      const dataWith = (color: string) => ({ user: { __typename: 'User', id: '1', theme: { color } } });

      const http: Exchange = () => ({
        name: 'http',
        io: (ops$) =>
          pipe(
            ops$,
            filter((op): op is RequestOperation => op.variant === 'request'),
            mergeMap((op) =>
              fromPromise(
                Promise.resolve(
                  op.artifact.kind === 'mutation'
                    ? { operation: op, errors: [new GraphQLError('Not allowed')] }
                    : { operation: op, data: dataWith('red'), errors: [] },
                ),
              ),
            ),
          ),
      });
      const client = new Client({ schema, scalars: {}, exchanges: [cacheExchange(), http] });

      let data: unknown;
      const seen: unknown[] = [];
      pipe(
        client.executeQuery(query, {}),
        subscribe({
          next: (result) => {
            const patches = result.metadata?.cache?.patches;
            data = patches ? applyPatchesImmutable(data, patches) : result.data;
            seen.push(data);
          },
        }),
      );
      await vi.waitFor(() => expect(seen).toHaveLength(1));

      const metadata = { cache: { optimisticResponse: dataWith('blue') as never } };
      await expect(client.mutation(mutation, {}, { metadata })).rejects.toThrow();

      expect(seen).toEqual([dataWith('red'), dataWith('blue'), dataWith('red')]);
    });
  });

  describe('data that only an optimistic layer had', () => {
    const field = (name: string, selections?: Selection[], type = 'String'): Selection => ({
      kind: 'Field',
      name,
      type,
      ...(selections && { selections }),
    });
    const user = (name: string, ...fields: string[]) =>
      field(name, [field('__typename'), field('id'), ...fields.map((fieldName) => field(fieldName))], 'User');
    const userData = (id: string, data?: object) => ({ __typename: 'User', id, ...data });

    const setup = () => {
      const network = makeSubject<OperationResult>();
      const requests: RequestOperation[] = [];
      const http: Exchange = () => ({
        name: 'http',
        io: (ops$) => {
          pipe(ops$, subscribe({ next: (op) => void (op.variant === 'request' && requests.push(op)) }));
          return network.source;
        },
      });
      const cacheClient = new Client({ schema, scalars: {}, exchanges: [cacheExchange(), http] });

      const mutate = (name: string, selections: Selection[], optimisticResponse?: object) => {
        const mutation: Artifact<'mutation'> = { kind: 'mutation', name, body: '', selections };
        const metadata = { cache: { optimisticResponse: optimisticResponse as never } };
        pipe(cacheClient.executeMutation(mutation, {}, { metadata }), subscribe({ next: () => {} }));
      };

      const reply = (name: string, result: { data: unknown } | { errors: OperationResult['errors'] }) => {
        const operation = requests.findLast((op) => op.artifact.name === name)!;
        network.next({ operation, ...result });
      };

      return {
        cacheClient,
        mutate,
        succeed: (name: string, data: object) => reply(name, { data }),
        fail: (name: string) => reply(name, { errors: [new GraphQLError('Not allowed')] }),
        write: (selections: Selection[], data: object) => {
          mutate('Write', selections);
          reply('Write', { data });
        },
        requestsOf: (name: string) => requests.filter((op) => op.artifact.name === name).length,
        observe: (name: string, selections: Selection[], fetchPolicy?: FetchPolicy) => {
          const query: Artifact<'query'> = { kind: 'query', name, body: '', selections };
          const seen: { data: unknown; stale: boolean; error: boolean }[] = [];
          let data: unknown;
          let changed: unknown;
          pipe(
            cacheClient.executeQuery(query, {}, { fetchPolicy }),
            subscribe({
              next: (result) => {
                const patches = result.metadata?.cache?.patches;
                const error = !!result.errors && result.errors.length > 0;
                if (patches) {
                  data = applyPatchesImmutable(data, patches);
                  const replaced = applyPatchesMutable(changed, structuredClone(patches));
                  if (replaced !== undefined) changed = replaced;
                } else if (!error) {
                  ({ data } = result);
                  changed = structuredClone(result.data);
                }
                expect(changed).toEqual(data);
                seen.push({ data, stale: result.metadata?.cache?.stale ?? false, error });
              },
            }),
          );
          return seen;
        },
      };
    };

    const shown = (data: unknown) => ({ data, stale: false, error: false });
    const nameOnly = [user('user', 'name')];
    const emailOnly = [user('user', 'email')];
    const nameAndEmail = [user('user', 'name', 'email')];
    const ann = { user: userData('1', { name: 'Ann', email: 'ann@example.com' }) };
    const bob = (email: string) => ({ user: userData('2', { name: 'Bob', email }) });

    /** The query waits for the email of another user, and the layer supplies it. */
    const waitForEmail = (fetchPolicy: FetchPolicy) => {
      const context = setup();
      context.write(nameAndEmail, ann);
      const seen = context.observe('GetUser', nameAndEmail, fetchPolicy);
      if (fetchPolicy === 'cache-and-network') context.succeed('GetUser', ann);
      context.write(nameOnly, { user: userData('2', { name: 'Bob' }) });
      context.mutate('SetEmail', emailOnly, { user: userData('2', { email: 'optimistic' }) });
      expect(seen).toEqual([shown(ann), shown(bob('optimistic'))]);
      seen.length = 0;
      return { ...context, seen, before: context.requestsOf('GetUser') };
    };

    it.each<FetchPolicy>(['cache-first', 'cache-and-network'])(
      'should request the data again after the mutation fails with %s',
      (fetchPolicy) => {
        const { fail, succeed, requestsOf, seen, before } = waitForEmail(fetchPolicy);

        fail('SetEmail');
        expect(seen).toEqual([{ data: bob('optimistic'), stale: true, error: false }]);
        expect(requestsOf('GetUser')).toBe(before + 1);

        succeed('GetUser', bob('bob@example.com'));
        expect(seen.at(-1)).toEqual(shown(bob('bob@example.com')));
        expect(requestsOf('GetUser')).toBe(before + 1);
      },
    );

    it('should go back to null without a request after the mutation fails with cache-only', () => {
      const { fail, write, requestsOf, seen } = waitForEmail('cache-only');

      fail('SetEmail');
      expect(seen).toEqual([shown(null)]);

      write(nameOnly, { user: userData('2', { name: 'Bobby' }) });
      expect(seen).toEqual([shown(null)]);

      write(nameAndEmail, bob('bob@example.com'));
      expect(seen).toEqual([shown(null), shown(bob('bob@example.com'))]);
      expect(requestsOf('GetUser')).toBe(0);
    });

    it('should show a cache-only query optimistic data, then null, and then all data once it is cached', () => {
      const { mutate, fail, write, requestsOf, observe } = setup();
      const seen = observe('GetUser', nameAndEmail, 'cache-only');

      mutate('SetUser', nameAndEmail, bob('optimistic'));
      fail('SetUser');
      write(nameOnly, ann);
      expect(seen).toEqual([shown(null), shown(bob('optimistic')), shown(null)]);

      write(emailOnly, ann);
      write(emailOnly, { user: userData('1', { email: 'new@example.com' }) });
      expect(seen.slice(3)).toEqual([
        shown(ann),
        shown({ user: userData('1', { name: 'Ann', email: 'new@example.com' }) }),
      ]);
      expect(requestsOf('GetUser')).toBe(0);
    });

    it.each<FetchPolicy>(['cache-first', 'cache-and-network', 'cache-only'])(
      'should go straight to the data of the server after the mutation succeeds with %s',
      (fetchPolicy) => {
        const { succeed, requestsOf, seen, before } = waitForEmail(fetchPolicy);

        succeed('SetEmail', { user: userData('2', { email: 'bob@example.com' }) });

        expect(seen).toEqual([shown(bob('bob@example.com'))]);
        expect(requestsOf('GetUser')).toBe(before);
      },
    );

    it('should replace an optimistic list with the list of the server', () => {
      const { mutate, succeed, observe, requestsOf } = setup();
      const users = (...ids: string[]) => ({ users: ids.map((id) => userData(id, { name: `Name ${id}` })) });
      mutate('SetUsers', [user('users', 'name')], users('2', '4'));
      const seen = observe('GetUsers', [user('users', 'name')]);

      succeed('SetUsers', users('3'));

      expect(seen).toEqual([shown(users('2', '4')), shown(users('3'))]);
      expect(requestsOf('GetUsers')).toBe(0);
    });

    it('should not send a second request while the first one runs', () => {
      const { mutate, fail, succeed, observe, requestsOf } = setup();
      mutate('SetUser', nameAndEmail, bob('optimistic'));
      const seen = observe('GetUser', nameAndEmail, 'cache-and-network');

      fail('SetUser');
      expect(requestsOf('GetUser')).toBe(1);

      succeed('GetUser', ann);
      expect(seen.at(-1)).toEqual(shown(ann));
    });

    it('should not repeat a request that fails as well', () => {
      const { mutate, fail, observe, requestsOf } = setup();
      mutate('SetUser', nameAndEmail, bob('optimistic'));
      const seen = observe('GetUser', nameAndEmail);

      fail('SetUser');
      fail('GetUser');

      expect(seen.at(-1)).toEqual({ data: bob('optimistic'), stale: false, error: true });
      expect(requestsOf('GetUser')).toBe(1);
    });

    it('should not stay stale when the server sends the optimistic data', () => {
      const { write, mutate, fail, succeed, observe } = setup();
      write([user('me', 'name', 'email')], { me: ann.user });
      mutate('SetUser', [user('user')], { user: userData('1') });
      const seen = observe('GetUser', nameAndEmail);

      fail('SetUser');
      succeed('GetUser', ann);

      expect(seen).toEqual([shown(ann), { data: ann, stale: true, error: false }, shown(ann)]);
    });

    it('should wait for the last layer that has the data', () => {
      const { mutate, fail, observe, requestsOf } = setup();
      mutate('First', nameAndEmail, bob('first'));
      mutate('Second', nameAndEmail, bob('second'));
      const seen = observe('GetUser', nameAndEmail);

      fail('Second');
      expect(seen).toEqual([shown(bob('second')), shown(bob('first'))]);
      expect(requestsOf('GetUser')).toBe(0);

      fail('First');
      expect(requestsOf('GetUser')).toBe(1);
    });

    it('should request a field inside an object without a key', () => {
      const { write, mutate, fail, observe, requestsOf } = setup();
      const theme = (...fields: string[]) => [
        field(
          'theme',
          fields.map((name) => field(name)),
          'Theme',
        ),
      ];
      write(theme('color'), { theme: { color: 'red' } });
      mutate('SetSize', theme('size'), { theme: { size: 5 } });
      const seen = observe('GetTheme', theme('color', 'size'));

      fail('SetSize');

      expect(seen).toEqual([
        shown({ theme: { color: 'red', size: 5 } }),
        { data: { theme: { color: 'red', size: 5 } }, stale: true, error: false },
      ]);
      expect(requestsOf('GetTheme')).toBe(1);
    });

    it('should request a field that only a fragment of the query selects', () => {
      const { write, mutate, fail, observe, requestsOf } = setup();
      write(nameOnly, { user: userData('2', { name: 'Bob' }) });
      mutate('SetEmail', emailOnly, { user: userData('2', { email: 'optimistic' }) });
      observe('GetUser', [
        field(
          'user',
          [
            field('__typename'),
            field('id'),
            { kind: 'FragmentSpread', name: 'Card', selections: [field('name'), field('email')] },
          ],
          'User',
        ),
      ]);

      fail('SetEmail');

      expect(requestsOf('GetUser')).toBe(1);
    });

    it('should keep the data from before the mutation if its result lacks a field', () => {
      const { write, mutate, succeed, observe, requestsOf } = setup();
      write(nameAndEmail, ann);
      const seen = observe('GetUser', nameAndEmail);
      mutate('SetUser', nameOnly, { user: userData('1', { name: 'optimistic' }) });

      succeed('SetUser', { user: userData('2', { name: 'Bob' }) });

      expect(seen.at(-1)).toEqual(shown(ann));
      expect(requestsOf('GetUser')).toBe(0);
    });

    it('should show the result when the rollback has completed the query', () => {
      const { write, mutate, succeed, fail, observe } = setup();
      write([user('user')], { user: userData('1') });
      mutate('SetName', nameOnly, { user: userData('1', { name: 'optimistic' }) });
      const seen = observe('GetUser', nameOnly, 'cache-only');
      fail('SetName');
      expect(seen.at(-1)).toEqual(shown(null));

      const both = [user('user'), user('me', 'name')];
      mutate('SwitchUser', both, { user: userData('2'), me: userData('1', { name: 'optimistic' }) });
      write([user('me', 'name')], { me: userData('1', { name: 'Ann' }) });
      succeed('SwitchUser', { user: userData('1'), me: userData('1', { name: 'Anna' }) });

      expect(seen.at(-1)).toEqual(shown({ user: userData('1', { name: 'Anna' }) }));
    });

    describe('a fragment list with an item that the cache does not have', () => {
      const card = [
        field('__typename'),
        field('id'),
        field('name'),
        field('friends', [field('__typename'), field('id')]),
      ];
      const spread: Selection = { kind: 'FragmentSpread', name: 'Card', selections: card };
      const users = [field('users', [field('__typename'), field('id'), spread], 'User')];
      const person = (id: string, name: string, ...friends: string[]) =>
        userData(id, { name, friends: friends.map((friend) => userData(friend)) });

      /** The mutation has failed, and the list mounts while the query still shows the rejected item. */
      const mountList = () => {
        const context = setup();
        context.write(users, { users: [person('1', 'Ann')] });
        const seen = context.observe('GetUsers', users);
        context.mutate('AddUser', users, { users: [person('1', 'Ann'), person('2', 'Rejected')] });
        context.fail('AddUser');

        const refs = [{ __fragmentRef: 'User:1' }, { __fragmentRef: 'User:2' }] as unknown as FragmentRefs<'Card'>[];
        const list: unknown[] = [];
        const sent: string[] = [];
        pipe(
          context.cacheClient.executeFragment({ kind: 'fragment', name: 'Card', body: '', selections: card }, refs),
          subscribe({
            next: ({ data, metadata }) => {
              const patches = metadata?.cache?.patches;
              sent.push(patches ? 'patches' : 'data');
              list.push(patches ? applyPatchesImmutable(list.at(-1), patches) : data);
            },
          }),
        );
        expect(list).toEqual([null]);
        return { ...context, seen, list, sent };
      };

      it('should not send it patches, and update the queries after it', () => {
        const { write, observe, list } = mountList();
        const later = observe('Later', [field('users', card, 'User')]);

        write(users, { users: [person('1', 'Anna', '3')] });

        expect(list).toEqual([null]);
        expect(later.at(-1)).toEqual(shown({ users: [person('1', 'Anna', '3')] }));
      });

      it('should send it all data once every item is there, and patches after that', () => {
        const { write, list, sent } = mountList();

        write(users, { users: [person('1', 'Anna', '3')] });
        write([field('user', card, 'User')], { user: person('2', 'Bob') });
        expect(list).toEqual([null, [person('1', 'Anna', '3'), person('2', 'Bob')]]);

        write(users, { users: [person('1', 'Anna', '3', '4'), person('2', 'Bob', '5')] });
        expect(list.at(-1)).toEqual([person('1', 'Anna', '3', '4'), person('2', 'Bob', '5')]);
        expect(sent).toEqual(['data', 'data', 'patches', 'patches']);
      });

      it('should not apply a change twice that completes the list', () => {
        const { write, list } = mountList();

        write(users, { users: [person('2', 'Bob', '5'), person('1', 'Anna', '3')] });

        expect(list.at(-1)).toEqual([person('1', 'Anna', '3'), person('2', 'Bob', '5')]);
      });
    });

    it('should not send a patch to a fragment that has started without data', () => {
      const { cacheClient, write } = setup();
      write(nameOnly, { user: userData('1', { name: 'Ann' }) });
      const ref = { __fragmentRef: 'User:1' } as unknown as FragmentRefs<'Card'>;
      const card = [field('__typename'), field('id'), field('name'), field('email')];
      const results: OperationResult[] = [];
      pipe(
        cacheClient.executeFragment({ kind: 'fragment', name: 'Card', body: '', selections: card }, ref),
        subscribe({ next: (result) => void results.push(result) }),
      );

      write(nameAndEmail, { user: userData('1', { name: 'Ann', email: 'a@example.com' }) });
      write(nameAndEmail, { user: userData('1', { name: 'Anna', email: 'a@example.com' }) });
      cacheClient.extension('cache').invalidate({ __typename: 'User', id: '1' });

      expect(results).toEqual([]);
    });

    it('should not request the data of a query that stops when it hears of the loss', () => {
      const { cacheClient, mutate, fail, requestsOf } = setup();
      mutate('SetUser', nameAndEmail, bob('optimistic'));
      const query: Artifact<'query'> = { kind: 'query', name: 'GetUser', body: '', selections: nameAndEmail };
      const stop = pipe(
        cacheClient.executeQuery(query, {}),
        subscribe({ next: ({ metadata }) => void (metadata?.cache?.stale && stop()) }),
      );

      fail('SetUser');

      expect(requestsOf('GetUser')).toBe(0);
    });
  });

  describe('data that an invalidation brings before the first result', () => {
    const setup = () => {
      const requests: ((result: Partial<OperationResult>) => void)[] = [];
      const server: Exchange = () => ({
        name: 'server',
        io: (ops$) =>
          pipe(
            ops$,
            filter((operation) => operation.variant === 'request'),
            mergeMap((operation) => {
              const { source, next } = makeSubject<OperationResult>();
              requests.push((result) => next({ operation, ...result }));
              return source;
            }),
          ),
      });
      const client = new Client({ schema: { ...schema, scalars: {} }, exchanges: [cacheExchange(), server] });
      const fields = ['__typename', 'id', 'name'].map((name) => ({ kind: 'Field' as const, name, type: 'String' }));
      const selections: Selection[] = [{ kind: 'Field', name: 'user', type: 'User', selections: fields }];
      const user = (name: string) => ({ data: { user: { __typename: 'User', id: '1', name } } });
      const follow = (name: string) => {
        const view: { data?: unknown; stale?: boolean } = {};
        pipe(
          client.executeQuery({ kind: 'query', name, body: '', selections }, {}),
          subscribe({
            next: ({ data, metadata, errors }) => {
              if (errors?.length) return;
              const patches = metadata?.cache?.patches;
              view.data = patches ? applyPatchesImmutable(view.data, patches) : data;
              view.stale = metadata?.cache?.stale ?? false;
            },
          }),
        );
        return view;
      };

      const waiting = follow('Waiting');
      follow('Other');
      requests[1]!(user('Alice'));
      client.extension('cache').invalidate({ __typename: 'User', id: '1' });
      expect(waiting).toEqual({ ...user('Alice'), stale: true });
      // The invalidation has sent both queries again.
      return { waiting, user, answerWaiting: requests[2]!, answerOther: requests[3]! };
    };

    it('should follow the cache when the request of the query fails', () => {
      const { waiting, user, answerWaiting, answerOther } = setup();

      answerWaiting({ errors: [new GraphQLError('failed')] });
      answerOther(user('Bob'));

      expect(waiting).toEqual({ ...user('Bob'), stale: false });
    });

    it('should end the stale state when the result has the same data', () => {
      const { waiting, user, answerWaiting } = setup();

      answerWaiting(user('Alice'));

      expect(waiting).toEqual({ ...user('Alice'), stale: false });
    });
  });

  describe('clear', () => {
    const query = (name: string): Artifact<'query'> => ({
      kind: 'query',
      name,
      body: '',
      selections: [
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
      ],
    });
    const userData = (name: string) => ({ user: { __typename: 'User', id: '1', name } });

    /** A client whose server is answered by hand, or at once with `sync`. */
    const setup = ({ sync = false } = {}) => {
      let name = 'Alice';
      const sent: { operation: RequestOperation; answer: () => void }[] = [];
      const server: Exchange = () => ({
        name: 'server',
        io: (ops$) =>
          pipe(
            ops$,
            filter((operation): operation is RequestOperation => operation.variant === 'request'),
            mergeMap((operation) => {
              const result: OperationResult = { operation, data: userData(name), errors: [] };
              const answers = makeSubject<OperationResult>();
              sent.push({ operation, answer: () => answers.next(result) });
              return sync ? fromValue(result) : answers.source;
            }),
          ),
      });
      const client = new Client({ schema: { ...schema, scalars: {} }, exchanges: [cacheExchange(), server] });
      const follow = (artifact: Artifact<'query'>, fetchPolicy?: FetchPolicy) => {
        const log: unknown[] = [];
        let data: unknown;
        const stop = pipe(
          client.executeQuery(artifact, {}, { fetchPolicy }),
          subscribe({
            next: ({ data: next, metadata }) => {
              const patches = metadata?.cache?.patches;
              data = patches ? applyPatchesImmutable(data, patches) : next;
              log.push(metadata?.cache?.cleared ? 'cleared' : (data as ReturnType<typeof userData> | null)?.user.name);
            },
          }),
        );
        return { log, stop };
      };
      return { client, cache: client.extension('cache'), sent, follow, rename: (next: string) => (name = next) };
    };

    it.each(['cache-first', 'cache-and-network'] as const)('should request a %s query again', (fetchPolicy) => {
      const { cache, sent, follow, rename } = setup();
      const { log } = follow(query('GetUser'), fetchPolicy);
      sent[0]!.answer();
      rename('Bob');

      cache.clear();
      expect(log).toEqual(['Alice', 'cleared']);
      expect(sent).toHaveLength(2);

      sent[1]!.answer();
      expect(log).toEqual(['Alice', 'cleared', 'Bob']);
    });

    it('should let the query follow the cache again', () => {
      const { cache, sent, follow, rename } = setup({ sync: true });
      const { log } = follow(query('GetUser'));
      cache.clear();
      rename('Bob');

      cache.invalidate({ __typename: 'User', id: '1' });

      expect(sent).toHaveLength(3);
      expect(log.at(-1)).toBe('Bob');
    });

    it('should clear every query before it sends the first request', () => {
      const { cache, sent, follow, rename } = setup({ sync: true });
      const { log: first } = follow(query('GetUser'));
      const { log: second } = follow(query('GetSameUser'));
      sent.length = 0;
      rename('Bob');

      cache.clear();

      expect(first).toEqual(['Alice', 'cleared', 'Bob']);
      expect(second).toEqual(['Alice', 'cleared', 'Bob']);
      expect(sent).toHaveLength(2);
    });

    it('should request a query again that still waits for its first result', () => {
      const { cache, sent, follow } = setup();
      const { log } = follow(query('GetUser'));

      cache.clear();

      // The receiver can still show the data of its previous variables.
      expect(log).toEqual(['cleared']);
      expect(sent).toHaveLength(2);
    });

    it('should send no request for a cache-only, a network-only or a stopped query', () => {
      const { cache, sent, follow } = setup({ sync: true });
      const network = follow(query('GetUser'), 'network-only');
      const cached = follow(query('GetUser'), 'cache-only');
      const stopped = follow(query('GetUser'));
      stopped.stop();
      sent.length = 0;

      cache.clear();

      expect(sent).toHaveLength(0);
      expect(network.log).toEqual(['Alice']);
      expect(cached.log).toEqual(['Alice', 'cleared', undefined]);
      expect(stopped.log).toEqual(['Alice']);
    });

    it('should wait for the new result when a callback clears the cache during the write of the old one', () => {
      const { client, cache, sent, follow, rename } = setup();
      follow(query('GetUser'));
      sent[0]!.answer();
      rename('Bob');
      const { log } = follow(query('GetUser'), 'cache-and-network');
      const stop = pipe(
        client.executeQuery(query('GetUser'), {}, { fetchPolicy: 'cache-only' }),
        subscribe({
          next: ({ metadata }) => {
            if (!metadata?.cache?.patches) return;
            stop();
            cache.clear();
          },
        }),
      );

      sent[1]!.answer();
      expect(log).toEqual(['Alice', 'Bob', 'cleared']);

      sent.at(-1)!.answer();
      expect(log).toEqual(['Alice', 'Bob', 'cleared', 'Bob']);
    });

    it('should show a cache-only query what a callback wrote during the clear', () => {
      const { client, cache, follow } = setup({ sync: true });
      const stop = pipe(
        client.executeQuery(query('GetUser'), {}),
        subscribe({
          next: ({ metadata }) => {
            if (!metadata?.cache?.cleared) return;
            stop();
            const mutation: Artifact<'mutation'> = { ...query('Rename'), kind: 'mutation' };
            const optimisticResponse = userData('Bob');
            pipe(
              client.executeMutation(mutation, {}, { metadata: { cache: { optimisticResponse } } } as never),
              publish,
            );
          },
        }),
      );
      const { log } = follow(query('GetUser'), 'cache-only');

      cache.clear();

      expect(log.at(-1)).not.toBeUndefined();
    });

    it('should not read the variables of a query again', () => {
      const { client, cache } = setup({ sync: true });
      const read = vi.fn(() => '1');
      const variables = {
        filter: {
          get id() {
            return read();
          },
        },
      };
      const artifact = query('GetUser');
      const user = artifact.selections[0] as Extract<Selection, { kind: 'Field' }>;
      const selections = [{ ...user, args: { filter: { kind: 'variable' as const, name: 'filter' } } }];
      pipe(client.executeQuery({ ...artifact, selections }, variables as never), publish);
      read.mockClear();

      cache.clear();

      expect(read).not.toHaveBeenCalled();
    });

    it('should let a query promise wait for the result of the new request', async () => {
      const { client, cache, sent, rename } = setup();
      const promise = client.query(query('GetUser'), {});
      rename('Bob');

      cache.clear();
      sent[1]!.answer();

      await expect(promise).resolves.toEqual(userData('Bob'));
    });

    it('should let a fragment follow the cache again', () => {
      const { client, cache, follow, rename } = setup({ sync: true });
      follow(query('GetUser'));
      const fragment: Artifact<'fragment'> = {
        kind: 'fragment',
        name: 'UserName',
        body: '',
        selections: [{ kind: 'Field', name: 'name', type: 'String' }],
      };
      const ref = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<string>;
      let data: unknown;
      pipe(
        client.executeFragment(fragment, ref),
        subscribe({
          next: (result) => {
            const patches = result.metadata?.cache?.patches;
            data = patches ? applyPatchesImmutable(data, patches) : result.data;
          },
        }),
      );
      expect(data).toEqual({ name: 'Alice' });
      rename('Bob');

      cache.clear();

      expect(data).toEqual({ name: 'Bob' });
    });
  });
});
