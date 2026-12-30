import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import type { Artifact } from '@mearie/shared';
import { dedupExchange } from './dedup.ts';
import { makeTestOperation, makeTestForward, testExchange } from './test-utils.ts';
import type { Operation, OperationResult } from '../exchange.ts';
import { makeSubject } from '../stream/sources/make-subject.ts';
import { pipe } from '../stream/pipe.ts';
import { subscribe } from '../stream/sinks/subscribe.ts';
import { filter } from '../stream/operators/filter.ts';
import { mergeMap } from '../stream/operators/merge-map.ts';
import { fromPromise } from '../stream/sources/from-promise.ts';
import { createClient, type FetchPolicy } from '../client.ts';
import { applyPatchesImmutable } from '../cache/patch.ts';
import { cacheExchange } from './cache.ts';

/**
 * Runs the exchange over a `forward` that never answers on its own.
 * @returns What was forwarded, what came out, and ways to send an operation and to answer one.
 */
const runExchange = () => {
  const operations = makeSubject<Operation>();
  const answers = makeSubject<OperationResult>();
  const forwarded: Operation[] = [];
  const received: string[] = [];

  const unsubscribe = pipe(
    operations.source,
    dedupExchange()({
      forward: (ops$) => {
        pipe(ops$, subscribe({ next: (op) => void forwarded.push(op) }));
        return answers.source;
      },
      client: null as never,
    }).io,
    subscribe({ next: (result) => void received.push(`${result.operation.key}: ${String(result.data)}`) }),
  );

  return {
    received,
    unsubscribe,
    send: async (...ops: Operation[]) => {
      for (const op of ops) operations.next(op);
      await vi.advanceTimersByTimeAsync(0);
    },
    answer: (index: number, data: unknown) => {
      answers.next({ operation: forwarded[index]!, data });
    },
    /** What was forwarded, named after the operation it was first forwarded for. */
    get forwarded() {
      return forwarded.map((op) => `${op.variant} ${op.key.split(':')[0]}`);
    },
    get forwardedKeys() {
      return forwarded.map((op) => op.key);
    },
  };
};

const getUser = (key: string, metadata?: Record<string, unknown>) =>
  makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key, metadata });

const teardown = (key: string) => makeTestOperation({ variant: 'teardown', key });

describe('dedupExchange', () => {
  describe('basic deduplication', () => {
    it('should deduplicate identical queries', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op, data: { test: true } };
      });

      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });

      const results = await testExchange(exchange, forward, [op1, op2]);

      expect(forwardedOps).toHaveLength(1);
      expect(results).toHaveLength(2);
      expect(results[0]!.data).toEqual({ test: true });
      expect(results[1]!.data).toEqual({ test: true });
    });

    it('should not deduplicate different queries', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op, data: { test: true } };
      });

      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: 2 } });

      await testExchange(exchange, forward, [op1, op2]);

      expect(forwardedOps).toHaveLength(2);
    });

    it('should not deduplicate mutations', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op, data: { test: true } };
      });

      const op1 = makeTestOperation({ kind: 'mutation', name: 'CreateUser', variables: { name: 'Alice' } });
      const op2 = makeTestOperation({ kind: 'mutation', name: 'CreateUser', variables: { name: 'Alice' } });

      await testExchange(exchange, forward, [op1, op2]);

      expect(forwardedOps).toHaveLength(2);
    });
  });

  describe('dedup key generation', () => {
    it('should treat same name and variables as duplicate', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ name: 'GetPosts', variables: { limit: 10 } });
      const op2 = makeTestOperation({ name: 'GetPosts', variables: { limit: 10 } });

      await testExchange(exchange, forward, [op1, op2]);

      expect(forwardedOps).toHaveLength(1);
    });

    it('should treat different names as different', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ name: 'GetUser', variables: {} });
      const op2 = makeTestOperation({ name: 'GetPost', variables: {} });

      await testExchange(exchange, forward, [op1, op2]);

      expect(forwardedOps).toHaveLength(2);
    });

    it('should treat different variables as different', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: '1' } });
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: '2' } });

      await testExchange(exchange, forward, [op1, op2]);

      expect(forwardedOps).toHaveLength(2);
    });

    it('should handle empty variables', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ name: 'GetPosts', variables: {} });
      const op2 = makeTestOperation({ name: 'GetPosts', variables: {} });

      await testExchange(exchange, forward, [op1, op2]);

      expect(forwardedOps).toHaveLength(1);
    });
  });

  describe('fetch policy', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    const withPolicy = (key: string, fetchPolicy?: string) => getUser(key, { cache: { fetchPolicy } });

    it('should only join queries with the same fetch policy', async () => {
      const run = runExchange();

      await run.send(
        withPolicy('a', 'network-only'),
        withPolicy('b', 'cache-first'),
        withPolicy('c', 'network-only'),
        withPolicy('d'),
        getUser('e'),
      );

      expect(run.forwarded).toEqual(['request a', 'request b', 'request d']);
    });

    it('should join subscriptions whatever their metadata says about the cache', async () => {
      const run = runExchange();
      const subscription = (key: string, fetchPolicy?: string) =>
        makeTestOperation({ kind: 'subscription', name: 'OnUser', key, metadata: { cache: { fetchPolicy } } });

      await run.send(subscription('a', 'network-only'), subscription('b'));

      expect(run.forwarded).toEqual(['request a']);
    });
  });

  describe('result distribution', () => {
    it('should send result to all deduplicated operations', async () => {
      const exchange = dedupExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { id: '1', name: 'Alice' },
      }));

      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });
      const op3 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });

      const results = await testExchange(exchange, forward, [op1, op2, op3]);

      expect(results).toHaveLength(3);
      expect(results[0]!.data).toEqual({ id: '1', name: 'Alice' });
      expect(results[1]!.data).toEqual({ id: '1', name: 'Alice' });
      expect(results[2]!.data).toEqual({ id: '1', name: 'Alice' });
    });

    it('should preserve original operation keys in results', async () => {
      const exchange = dedupExchange();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { test: true },
      }));

      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-1' });
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-2' });
      const op3 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-3' });

      const results = await testExchange(exchange, forward, [op1, op2, op3]);

      expect(results).toHaveLength(3);
      expect(results[0]!.operation.key).toBe('op-1');
      expect(results[1]!.operation.key).toBe('op-2');
      expect(results[2]!.operation.key).toBe('op-3');
    });
  });

  describe('teardown handling', () => {
    it('should forward teardown when all subscribers torn down', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-1' });
      const teardown1 = makeTestOperation({ variant: 'teardown', key: 'op-1' });

      await testExchange(exchange, forward, [op1, teardown1]);

      const teardowns = forwardedOps.filter((op) => op.variant === 'teardown');
      expect(teardowns).toHaveLength(1);
    });

    it('should not forward teardown while subscribers remain', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-1' });
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-2' });
      const teardown1 = makeTestOperation({ variant: 'teardown', key: 'op-1' });

      await testExchange(exchange, forward, [op1, op2, teardown1]);

      const teardowns = forwardedOps.filter((op) => op.variant === 'teardown');
      expect(teardowns).toHaveLength(0);
    });

    it('should track multiple subscribers per operation', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-1' });
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-2' });
      const op3 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-3' });
      const teardown1 = makeTestOperation({ variant: 'teardown', key: 'op-1' });
      const teardown2 = makeTestOperation({ variant: 'teardown', key: 'op-2' });
      const teardown3 = makeTestOperation({ variant: 'teardown', key: 'op-3' });

      await testExchange(exchange, forward, [op1, op2, op3, teardown1, teardown2, teardown3]);

      const teardowns = forwardedOps.filter((op) => op.variant === 'teardown');
      expect(teardowns).toHaveLength(1);
    });
  });

  describe('skip deduplication', () => {
    it('should skip dedup when metadata.dedup.skip is true', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({
        name: 'GetUser',
        variables: { id: 1 },
        metadata: { dedup: { skip: true } },
      });
      const op2 = makeTestOperation({
        name: 'GetUser',
        variables: { id: 1 },
        metadata: { dedup: { skip: true } },
      });

      await testExchange(exchange, forward, [op1, op2]);

      expect(forwardedOps).toHaveLength(2);
    });
  });

  describe('operation forwarding', () => {
    it('should forward only one operation for duplicates', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });
      const op3 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });

      await testExchange(exchange, forward, [op1, op2, op3]);

      const requests = forwardedOps.filter((op) => op.variant === 'request');
      expect(requests).toHaveLength(1);
    });

    it('should forward all mutations', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ kind: 'mutation', name: 'CreateUser' });
      const op2 = makeTestOperation({ kind: 'mutation', name: 'CreateUser' });
      const op3 = makeTestOperation({ kind: 'mutation', name: 'CreateUser' });

      await testExchange(exchange, forward, [op1, op2, op3]);

      const mutations = forwardedOps.filter(
        (op) => op.variant === 'request' && 'artifact' in op && op.artifact.kind === 'mutation',
      );
      expect(mutations).toHaveLength(3);
    });

    it('should forward subscriptions', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ kind: 'subscription', name: 'OnUserUpdated' });
      const op2 = makeTestOperation({ kind: 'subscription', name: 'OnUserUpdated' });

      await testExchange(exchange, forward, [op1, op2]);

      const subscriptions = forwardedOps.filter(
        (op) => op.variant === 'request' && 'artifact' in op && op.artifact.kind === 'subscription',
      );
      expect(subscriptions).toHaveLength(1);
    });
  });

  describe('late subscriber', () => {
    it('should deliver result to a subscriber that arrives after the first result has been delivered', async () => {
      const exchange = dedupExchange();
      const results: OperationResult[] = [];

      vi.useFakeTimers();

      const subject = makeSubject<Operation>();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { user: { id: 1 } },
      }));

      const unsubscribe = pipe(
        subject.source,
        exchange({ forward, client: null as never }).io,
        subscribe({
          next: (result) => {
            results.push(result);
          },
        }),
      );

      // 1. Send first operation and wait for its result
      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-1' });
      subject.next(op1);
      await vi.runAllTimersAsync();

      expect(results).toHaveLength(1);
      expect(results[0]!.operation.key).toBe('op-1');
      expect(results[0]!.data).toEqual({ user: { id: 1 } });

      // 2. Send second operation with same dedupKey AFTER first result delivered
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-2' });
      subject.next(op2);
      await vi.runAllTimersAsync();

      // op2 should also receive data
      expect(results).toHaveLength(2);
      expect(results[1]!.operation.key).toBe('op-2');
      expect(results[1]!.data).toEqual({ user: { id: 1 } });

      unsubscribe();
      vi.useRealTimers();
    });
  });

  describe('teardown race condition with delay', () => {
    it('should not deliver duplicate results after rapid teardown and resubscribe', async () => {
      const exchange = dedupExchange();
      const results: OperationResult[] = [];

      vi.useFakeTimers();

      const subject = makeSubject<Operation>();
      const forward = makeTestForward((op) => ({
        operation: op,
        data: { user: { id: 1 } },
      }));

      const unsubscribe = pipe(
        subject.source,
        exchange({ forward, client: null as never }).io,
        subscribe({
          next: (result) => {
            results.push(result);
          },
        }),
      );

      // Simulate Svelte $effect re-run: subscribe → teardown → resubscribe
      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-1' });
      subject.next(op1);

      // Teardown arrives before delay(0) fires — op-1 not yet delivered downstream
      const teardown1 = makeTestOperation({ variant: 'teardown', key: 'op-1' });
      subject.next(teardown1);

      // Resubscribe with same query, new key
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: 1 }, key: 'op-2' });
      subject.next(op2);

      await vi.runAllTimersAsync();

      // op-2 should receive exactly one result, not two
      const op2Results = results.filter((r) => r.operation.key === 'op-2');
      expect(op2Results).toHaveLength(1);

      unsubscribe();
      vi.useRealTimers();
    });
  });

  describe('operations that outlive their first result', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should send later results only to the operations that wait for them', async () => {
      const run = runExchange();

      await run.send(getUser('a'), getUser('b'));
      run.answer(0, 'first');
      await run.send(getUser('c'));
      run.answer(1, 'second');
      run.answer(0, 'update');

      expect(run.forwarded).toEqual(['request a', 'request c']);
      expect(run.received).toEqual(['a: first', 'b: first', 'c: second', 'a: update', 'b: update']);
    });

    it('should join an operation to the newest one that is out', async () => {
      const run = runExchange();

      await run.send(getUser('a'));
      run.answer(0, 'first');
      await run.send(getUser('b'));
      run.answer(0, 'update');
      await run.send(getUser('c'));
      run.answer(1, 'second');

      expect(run.forwarded).toEqual(['request a', 'request b']);
      expect(run.received).toEqual(['a: first', 'a: update', 'b: second', 'c: second']);
    });

    it('should keep the operation that was forwarded when a later one is torn down', async () => {
      const run = runExchange();

      await run.send(getUser('a'));
      run.answer(0, 'first');
      await run.send(getUser('b'));
      run.answer(1, 'second');
      await run.send(teardown('b'));
      run.answer(0, 'update');

      expect(run.forwarded).toEqual(['request a', 'request b', 'teardown b']);
      expect(run.received).toEqual(['a: first', 'b: second', 'a: update']);
    });

    it('should tear down the operation that was forwarded, whichever leaves last', async () => {
      const run = runExchange();

      await run.send(getUser('a'), getUser('b'));
      await run.send(teardown('a'));
      run.answer(0, 'first');
      await run.send(teardown('b'));

      expect(run.forwarded).toEqual(['request a', 'teardown a']);
      expect(run.received).toEqual(['b: first']);
    });

    it('should still forward when the first operation leaves before it was sent', async () => {
      const run = runExchange();

      await run.send(getUser('a'), getUser('b'), teardown('a'));
      run.answer(0, 'first');

      expect(run.forwarded).toEqual(['request a']);
      expect(run.received).toEqual(['b: first']);
    });

    it('should not forward an operation twice when it is sent again right after its teardown', async () => {
      const run = runExchange();

      await run.send(getUser('a'), teardown('a'), getUser('a'));

      expect(run.forwarded.filter((op) => op === 'request a')).toHaveLength(1);
    });

    it('should keep an operation that skips dedup apart from identical ones', async () => {
      const run = runExchange();

      await run.send(getUser('a'), getUser('fresh', { dedup: { skip: true } }), getUser('b'));
      run.answer(0, 'first');
      run.answer(1, 'fresh');

      expect(run.forwarded).toHaveLength(2);
      expect(run.received.toSorted()).toEqual(['a: first', 'b: first', 'fresh: fresh']);
    });

    it('should not join an operation to one that skips dedup', async () => {
      const run = runExchange();

      await run.send(getUser('fresh', { dedup: { skip: true } }), getUser('a'));

      expect(run.forwarded).toEqual(['request fresh', 'request a']);
    });

    it('should let an operation join a newer request after an older one is torn down', async () => {
      const run = runExchange();

      await run.send(getUser('a'));
      run.answer(0, 'first');
      await run.send(getUser('b'), teardown('a'), getUser('c'));
      run.answer(2, 'second');

      expect(run.forwarded).toEqual(['request a', 'teardown a', 'request b']);
      expect(run.received).toEqual(['a: first', 'b: second', 'c: second']);
    });

    it.each(['a', 'b'])('should keep results apart when %s leaves and is sent again', async (key) => {
      const run = runExchange();
      const other = key === 'a' ? 'b' : 'a';

      await run.send(getUser('a'), getUser('b'));
      run.answer(0, 'first');
      await run.send(teardown(key), getUser(key));
      run.answer(1, 'second');
      run.answer(0, 'update');
      run.answer(1, 'update');

      expect(run.received).toEqual(['a: first', 'b: first', `${key}: second`, `${other}: update`, `${key}: update`]);
    });

    it('should tear down a request once when its operation is sent again', async () => {
      const run = runExchange();

      await run.send(getUser('a'));
      await run.send(teardown('a'));
      await run.send(getUser('a'));

      expect(run.forwarded).toEqual(['request a', 'teardown a', 'request a']);
    });

    it('should tear down the old request of a retried operation at once', async () => {
      const run = runExchange();

      await run.send(getUser('a'));
      run.answer(0, 'error');
      const sent = run.send(getUser('a', { dedup: { skip: true } }));

      // The timer that delays the retry never fires if nobody listens to the client any more.
      expect(run.forwarded).toEqual(['request a', 'teardown a']);
      await sent;
    });

    it('should give each retried operation one result, whenever it is retried', async () => {
      const run = runExchange();
      const retried = { dedup: { skip: true } };

      await run.send(getUser('a'), getUser('b'));
      run.answer(0, 'error');
      await run.send(getUser('a', retried));
      run.answer(1, 'first');
      await run.send(getUser('b', retried));
      run.answer(3, 'second');

      expect(run.forwarded).toEqual(['request a', 'request a', 'teardown a', 'request b']);
      expect(run.forwardedKeys[2]).toBe(run.forwardedKeys[0]);
      expect(run.received).toEqual(['a: error', 'b: error', 'a: first', 'b: second']);
    });
  });

  describe('with the cache', () => {
    const field = (name: string, type = 'String') => ({ kind: 'Field' as const, name, type });
    const feedSelection = {
      ...field('feed', 'Feed'),
      selections: [
        field('__typename'),
        field('id', 'ID'),
        { ...field('posts', 'Post'), array: true, selections: [field('__typename'), field('id', 'ID')] },
      ],
    };

    const FeedQuery = { kind: 'query', name: 'Feed', body: '', selections: [feedSelection], variableDefs: [] } as const;
    const AddPost = {
      kind: 'mutation',
      name: 'AddPost',
      body: '',
      selections: [feedSelection],
      variableDefs: [],
    } as const;

    const setup = () => {
      let ids = ['1'];

      const client = createClient({
        schema: { entities: { Feed: { keyFields: ['id'] }, Post: { keyFields: ['id'] } }, inputs: {}, scalars: {} },
        exchanges: [
          dedupExchange(),
          cacheExchange(),
          () => ({
            name: 'server',
            io: (ops$) =>
              pipe(
                ops$,
                filter((op) => op.variant === 'request'),
                mergeMap((operation) => {
                  if (operation.artifact.kind === 'mutation') ids = [...ids, String(ids.length + 1)];
                  const posts = ids.map((id) => ({ __typename: 'Post', id }));
                  return fromPromise(
                    Promise.resolve({ operation, data: { feed: { __typename: 'Feed', id: 'f', posts } } }),
                  );
                }),
              ),
          }),
        ],
      });

      const mount = (source = client.executeQuery(FeedQuery as never)) => {
        const view = { data: undefined as unknown };
        const unsubscribe = pipe(
          source,
          subscribe({
            next: (result) => {
              const patches = result.metadata?.cache?.patches;
              view.data = patches ? applyPatchesImmutable(view.data, patches) : result.data;
            },
          }),
        );

        return {
          source,
          unsubscribe,
          get posts() {
            return (view.data as { feed: { posts: { id: string }[] } }).feed.posts.map((post) => post.id);
          },
        };
      };

      return {
        mount,
        mountWith: (fetchPolicy: FetchPolicy) =>
          mount(client.executeQuery(FeedQuery as Artifact<'query'>, {}, { fetchPolicy })),
        addPost: () => client.mutation(AddPost as never),
        /** Adds a post that the client does not know of. */
        addPostElsewhere: () => void (ids = [...ids, String(ids.length + 1)]),
      };
    };

    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

    it('should update every query once, whenever it was mounted', async () => {
      const { mount, addPost } = setup();

      const first = mount();
      const joined = mount();
      await settle();
      const later = mount();
      await settle();
      await addPost();

      expect([first.posts, joined.posts, later.posts]).toEqual([
        ['1', '2'],
        ['1', '2'],
        ['1', '2'],
      ]);
    });

    it('should update every query once after one of them is subscribed again', async () => {
      const { mount, addPost } = setup();

      const first = mount();
      const joined = mount();
      await settle();
      first.unsubscribe();
      const again = mount(first.source);
      await settle();
      await addPost();

      expect([joined.posts, again.posts]).toEqual([
        ['1', '2'],
        ['1', '2'],
      ]);
    });

    it('should keep updating a query when another one is unmounted', async () => {
      const { mount, addPost } = setup();

      const first = mount();
      await settle();
      const later = mount();
      await settle();
      later.unsubscribe();
      await addPost();

      expect(first.posts).toEqual(['1', '2']);
    });

    it('should keep updating a cached query that starts together with a network-only one', async () => {
      const { mountWith, addPost } = setup();

      mountWith('network-only');
      const cached = mountWith('cache-first');
      await settle();
      await addPost();

      expect(cached.posts).toEqual(['1', '2']);
    });

    it('should fetch a query that starts together with a cache-only one', async () => {
      const { mountWith } = setup();

      mountWith('cache-only');
      const fetched = mountWith('cache-first');
      await settle();

      expect(fetched.posts).toEqual(['1']);
    });

    it('should not answer a network-only query from the cache', async () => {
      const { mountWith, addPostElsewhere } = setup();

      mountWith('cache-first');
      await settle();
      addPostElsewhere();
      mountWith('cache-first');
      const fresh = mountWith('network-only');
      await settle();

      expect(fresh.posts).toEqual(['1', '2']);
    });
  });

  describe('complex scenarios', () => {
    it('should handle mixed operation types', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const query1 = makeTestOperation({ kind: 'query', name: 'GetUser', variables: { id: 1 } });
      const query2 = makeTestOperation({ kind: 'query', name: 'GetUser', variables: { id: 1 } });
      const mutation = makeTestOperation({ kind: 'mutation', name: 'CreateUser' });
      const subscription = makeTestOperation({ kind: 'subscription', name: 'OnUserUpdated' });

      await testExchange(exchange, forward, [query1, query2, mutation, subscription]);

      expect(forwardedOps).toHaveLength(3);
    });

    it('should handle multiple different operations', async () => {
      const exchange = dedupExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });

      const op1 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });
      const op2 = makeTestOperation({ name: 'GetUser', variables: { id: 1 } });
      const op3 = makeTestOperation({ name: 'GetUser', variables: { id: 2 } });
      const op4 = makeTestOperation({ name: 'GetPost', variables: { id: 1 } });

      await testExchange(exchange, forward, [op1, op2, op3, op4]);

      expect(forwardedOps).toHaveLength(3);
    });
  });
});
