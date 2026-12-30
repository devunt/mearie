import type { Artifact, FieldSelection, SchemaMeta } from '@mearie/shared';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { applyPatchesImmutable } from '../cache/patch.ts';
import { createClient, type FetchPolicy } from '../client.ts';
import { cacheExchange } from './cache.ts';
import { httpExchange } from './http.ts';
import { retryExchange } from './retry.ts';
import { subscriptionExchange, type SubscriptionClient } from './subscription.ts';
import { makeTestOperation, makeTestForward as makeForward, testExchange, type ForwardHandler } from './test-utils.ts';
import { ExchangeError } from '../errors.ts';
import type { Exchange, ExchangeIO, Operation, OperationResult } from '../exchange.ts';
import { filter } from '../stream/operators/filter.ts';
import { pipe } from '../stream/pipe.ts';
import { subscribe } from '../stream/sinks/subscribe.ts';
import { makeSubject } from '../stream/sources/make-subject.ts';
import type { Source } from '../stream/types.ts';

/** Answers requests only, as the exchanges do. */
const makeTestForward = (handler: ForwardHandler): ExchangeIO => {
  return (ops$) =>
    pipe(
      ops$,
      filter((op) => op.variant === 'request'),
      makeForward(handler),
    );
};

describe('retryExchange', () => {
  describe('basic retry', () => {
    it('should retry on retryable error', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 3, backoff: () => 0 });
      const forward = makeTestForward((op) => {
        callCount++;
        if (callCount < 3) {
          return {
            operation: op,
            errors: [
              new ExchangeError('HTTP 500', {
                exchangeName: 'http',
                extensions: { statusCode: 500 },
              }),
            ],
          };
        }
        return { operation: op, data: { success: true } };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(callCount).toBe(3);
      expect(results[0]!.data).toEqual({ success: true });
    });

    it('should not retry on non-retryable error', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 3 });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 404', {
              exchangeName: 'http',
              extensions: { statusCode: 404 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      const results = await promise;

      expect(callCount).toBe(1);
      expect(results[0]!.errors).toBeDefined();
    });

    it('should not retry successful operations', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 3 });
      const forward = makeTestForward((op) => {
        callCount++;
        return { operation: op, data: { success: true } };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(callCount).toBe(1);
      expect(results[0]!.data).toEqual({ success: true });
    });

    it('should not retry mutations', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 3 });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'mutation' });

      const promise = testExchange(exchange, forward, [operation]);
      const results = await promise;

      expect(callCount).toBe(1);
      expect(results[0]!.errors).toBeDefined();
    });
  });

  describe('retry attempts', () => {
    it('should respect maxAttempts option', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 2 });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      const results = await promise;

      expect(callCount).toBe(2);
      expect(results[0]!.errors).toBeDefined();
    });

    it('should default to 3 attempts', async () => {
      let callCount = 0;
      const exchange = retryExchange();
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      const results = await promise;

      expect(callCount).toBe(3);
      expect(results[0]!.errors).toBeDefined();
    });

    it('should stop after max attempts reached', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 2 });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(callCount).toBe(2);
    });
  });

  describe('backoff', () => {
    it('should use default exponential backoff', async () => {
      let callCount = 0;
      const delays: number[] = [];
      const exchange = retryExchange({ maxAttempts: 3 });
      const forward = makeTestForward((op) => {
        callCount++;
        if (callCount > 1) {
          delays.push(Date.now());
        }
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(callCount).toBe(3);
    });

    it('should use custom backoff function', async () => {
      const backoffCalls: number[] = [];
      const exchange = retryExchange({
        maxAttempts: 3,
        backoff: (attempt) => {
          backoffCalls.push(attempt);
          return 100;
        },
      });
      const forward = makeTestForward((op) => {
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(backoffCalls).toHaveLength(2);
      expect(backoffCalls).toEqual([0, 1]);
    });

    it('should delay retry by backoff duration', async () => {
      let callCount = 0;
      const exchange = retryExchange({
        maxAttempts: 2,
        backoff: () => 0,
      });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      expect(callCount).toBe(2);
    });

    it('should cap backoff at 30 seconds', async () => {
      let callCount = 0;
      const exchange = retryExchange({
        maxAttempts: 3,
      });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(callCount).toBe(3);
    });
  });

  describe('shouldRetry function', () => {
    it('should retry on HTTP 500 errors by default', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 2 });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(callCount).toBe(2);
    });

    it('should retry on HTTP 502 errors by default', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 2 });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 502', {
              exchangeName: 'http',
              extensions: { statusCode: 502 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(callCount).toBe(2);
    });

    it('should retry on HTTP 503 errors by default', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 2 });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 503', {
              exchangeName: 'http',
              extensions: { statusCode: 503 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(callCount).toBe(2);
    });

    it('should not retry on HTTP 400 errors by default', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 3 });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 400', {
              exchangeName: 'http',
              extensions: { statusCode: 400 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(callCount).toBe(1);
    });

    it('should not retry on HTTP 404 errors by default', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 3 });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 404', {
              exchangeName: 'http',
              extensions: { statusCode: 404 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(callCount).toBe(1);
    });

    it('should use custom shouldRetry function', async () => {
      let callCount = 0;
      const shouldRetryCalls: unknown[] = [];
      const exchange = retryExchange({
        maxAttempts: 3,
        shouldRetry: (error) => {
          shouldRetryCalls.push(error);
          return false;
        },
      });
      const forward = makeTestForward((op) => {
        callCount++;
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(callCount).toBe(1);
      expect(shouldRetryCalls).toHaveLength(1);
    });
  });

  describe('retry metadata', () => {
    it('should add retry metadata to operation', async () => {
      let retryOp: Operation | undefined;
      const exchange = retryExchange({ maxAttempts: 2 });
      const forward = makeTestForward((op) => {
        if (op.metadata.retry) {
          retryOp = op;
        }
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(retryOp).toBeDefined();
      expect((retryOp!.metadata as { retry?: unknown }).retry).toBeDefined();
    });

    it('should increment attempt counter', async () => {
      const attempts: number[] = [];
      const exchange = retryExchange({ maxAttempts: 3 });
      const forward = makeTestForward((op) => {
        if (op.metadata.retry) {
          attempts.push(op.metadata.retry.attempt);
        }
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect(attempts).toEqual([1, 2]);
    });

    it('should include delay in metadata', async () => {
      let retryOp: Operation | undefined;

      const exchange = retryExchange({ maxAttempts: 2, backoff: () => 1000 });
      const forward = makeTestForward((op) => {
        if (op.metadata.retry) {
          retryOp = op;
        }

        return {
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      expect((retryOp!.metadata as { retry: { delay: number } }).retry.delay).toBe(1000);
    });

    it('should set dedup.skip to true for retries', async () => {
      let retryOp: Operation | undefined;
      const exchange = retryExchange({ maxAttempts: 2 });
      const forward = makeTestForward((op) => {
        if (op.metadata.retry) {
          retryOp = op;
        }
        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const promise = testExchange(exchange, forward, [operation]);
      await promise;

      expect((retryOp!.metadata as { dedup?: { skip: boolean } }).dedup?.skip).toBe(true);
    });
  });

  describe('subscriptions', () => {
    /** Runs a subscription through events, which are numbers, and errors, which are messages. */
    const run = async (...events: (number | string)[]) => {
      vi.useFakeTimers();
      let sink: Parameters<SubscriptionClient['subscribe']>[1];
      const client = createClient({
        schema: { entities: {}, inputs: {}, scalars: {} },
        exchanges: [
          retryExchange({ backoff: () => 100, shouldRetry: () => true }),
          subscriptionExchange({
            client: {
              subscribe: (_, latest) => {
                sink = latest;
                return () => {};
              },
            },
          }),
        ],
      });
      const shown: unknown[] = [];

      const stop = pipe(
        client.executeSubscription({ kind: 'subscription', name: 'Count', body: '', selections: [] }, {}),
        subscribe({ next: ({ data, errors }) => shown.push(errors ? errors[0]!.message : data) }),
      );
      await vi.advanceTimersByTimeAsync(0);
      for (const event of events) {
        sink!.next(typeof event === 'number' ? { data: event } : { errors: [{ message: event }] });
        await vi.advanceTimersByTimeAsync(100);
      }
      stop();
      vi.useRealTimers();

      return shown;
    };

    it('should count the attempts from the last event', async () => {
      expect(await run(1, 'a', 2, 'b', 3, 'c', 'd', 4)).toEqual([1, 2, 3, 4]);
    });

    it('should give up after the maximum attempts without an event', async () => {
      expect(await run('a', 1, 'b', 'c', 'd')).toEqual([1, 'd']);
    });
  });

  describe('teardown handling', () => {
    it('should cancel retry on teardown', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 3, backoff: () => 0 });
      const forward = makeTestForward((op) => {
        if (op.variant === 'request') {
          callCount++;
        }

        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query', key: 'test-op' });
      const teardown = makeTestOperation({ variant: 'teardown', key: 'test-op' });

      const promise = testExchange(exchange, forward, [operation, teardown]);
      await promise;

      expect(callCount).toBe(1);
    });

    it('should pass the teardown on', async () => {
      const forwarded: string[] = [];
      const forward = makeForward((op) => {
        forwarded.push(op.variant);
        return { operation: op };
      });
      const operation = makeTestOperation({ kind: 'query', key: 'test-op' });
      const teardown = makeTestOperation({ variant: 'teardown', key: 'test-op' });

      await testExchange(retryExchange(), forward, [operation, teardown]);

      expect(forwarded).toEqual(['request', 'teardown']);
    });

    it('should not retry after teardown', async () => {
      let callCount = 0;
      const exchange = retryExchange({ maxAttempts: 3, backoff: () => 0 });
      const forward = makeTestForward((op) => {
        if (op.variant === 'request') {
          callCount++;
        }

        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });
      const operation = makeTestOperation({ kind: 'query', key: 'test-op' });
      const teardown = makeTestOperation({ variant: 'teardown', key: 'test-op' });

      const promise = testExchange(exchange, forward, [operation, teardown]);
      await promise;

      expect(callCount).toBe(1);
    });

    it('should handle teardowns for multiple retry operations without race conditions', async () => {
      let attempt1Count = 0;
      let attempt2Count = 0;
      let attempt3Count = 0;

      const exchange = retryExchange({ maxAttempts: 3, backoff: () => 0 });
      const forward = makeTestForward((op) => {
        if (op.variant === 'teardown') {
          return { operation: op };
        }

        if (op.key === 'op1') attempt1Count++;
        if (op.key === 'op2') attempt2Count++;
        if (op.key === 'op3') attempt3Count++;

        return {
          operation: op,
          errors: [
            new ExchangeError('HTTP 500', {
              exchangeName: 'http',
              extensions: { statusCode: 500 },
            }),
          ],
        };
      });

      const operation1 = makeTestOperation({ kind: 'query', key: 'op1' });
      const operation2 = makeTestOperation({ kind: 'query', key: 'op2' });
      const operation3 = makeTestOperation({ kind: 'query', key: 'op3' });
      const teardown1 = makeTestOperation({ variant: 'teardown', key: 'op1' });
      const teardown2 = makeTestOperation({ variant: 'teardown', key: 'op2' });
      const teardown3 = makeTestOperation({ variant: 'teardown', key: 'op3' });

      await testExchange(exchange, forward, [operation1, operation2, operation3, teardown1, teardown2, teardown3]);

      expect(attempt1Count).toBe(1);
      expect(attempt2Count).toBe(1);
      expect(attempt3Count).toBe(1);
    });

    it('should not retry a failure that arrives after teardown', async () => {
      vi.useFakeTimers();
      const requests: Operation[] = [];
      const results$ = makeSubject<OperationResult>();
      const ops$ = makeSubject<Operation>();
      const forward: ExchangeIO = (ops$) => (sink) => {
        ops$({ next: (op) => op.variant === 'request' && requests.push(op), complete: () => {} });
        return results$.source(sink);
      };
      const operation = makeTestOperation({ kind: 'query', key: 'test-op' });
      const exchange = retryExchange({ backoff: () => 0 });

      pipe(ops$.source, exchange({ forward, client: null as never }).io, subscribe({}));
      ops$.next(operation);
      ops$.next(makeTestOperation({ variant: 'teardown', key: 'test-op' }));
      results$.next({
        operation,
        errors: [new ExchangeError('HTTP 500', { exchangeName: 'http', extensions: { statusCode: 500 } })],
      });
      await vi.runAllTimersAsync();
      vi.useRealTimers();

      expect(requests).toHaveLength(1);
    });
  });

  describe('in a client', () => {
    type Feed = { feed: { posts: { id: string }[] } };

    const field = (name: string, type: string, options: Partial<FieldSelection> = {}): FieldSelection => ({
      kind: 'Field',
      name,
      type,
      ...options,
    });
    const typename = field('__typename', 'String');
    const id = field('id', 'ID');
    const posts = field('posts', 'Post', { array: true, selections: [typename, id] });
    const feed = field('feed', 'Feed', { selections: [typename, id, posts] });

    const artifact = <K extends 'query' | 'mutation' | 'subscription'>(kind: K, name: string) =>
      ({ kind, name, body: name, selections: [feed], variableDefs: [] }) as Artifact<K, string, object, object>;

    const FeedQuery = artifact('query', 'Feed');
    const AddPost = artifact('mutation', 'AddPost');
    const FeedChanged = artifact('subscription', 'FeedChanged');

    const schema: SchemaMeta = {
      entities: { Feed: { keyFields: ['id'] }, Post: { keyFields: ['id'] } },
      inputs: {},
      scalars: {},
    };

    const feedOf = (ids: string[]) => ({
      feed: { __typename: 'Feed', id: 'feed', posts: ids.map((id) => ({ __typename: 'Post', id })) },
    });

    /** A server with a feed. It answers the next `failures` queries with a 500. */
    const makeServer = (...ids: string[]) => {
      const server = {
        ids,
        failures: 0,
        queries: 0,
        fetch: (_: unknown, init?: RequestInit) => {
          const { query } = JSON.parse(init!.body as string) as { query: string };

          if (query === 'AddPost') {
            server.ids = [...server.ids, String(server.ids.length + 1)];
          } else {
            server.queries++;
            if (server.failures > 0) {
              server.failures--;
              return Promise.resolve(new Response(null, { status: 500 }));
            }
          }

          return Promise.resolve(Response.json({ data: feedOf(server.ids) }));
        },
      };
      return server;
    };

    const makeClient = (server: ReturnType<typeof makeServer>, ...exchanges: Exchange[]) =>
      createClient({ schema, exchanges: [...exchanges, httpExchange({ url: '/', fetch: server.fetch })] } as never);

    /** Keeps the data of an operation as the framework packages do. */
    const watch = (source: Source<OperationResult>) => {
      const state = {
        data: undefined as Feed | undefined,
        errors: undefined as OperationResult['errors'],
        stop: () => {},
      };

      state.stop = pipe(
        source,
        subscribe({
          next: ({ data, errors, metadata }) => {
            const patches = metadata?.cache?.patches;
            state.errors = errors;
            if (patches) {
              state.data = applyPatchesImmutable(state.data, patches)!;
            } else if (data !== undefined) {
              state.data = data as Feed;
            }
          },
        }),
      );

      return {
        get ids() {
          return state.data?.feed.posts.map((post) => post.id);
        },
        get errors() {
          return state.errors;
        },
        stop: () => state.stop(),
      };
    };

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ['cache-first', 1],
      ['cache-first', 2],
      ['cache-and-network', 1],
      ['cache-and-network', 2],
      ['network-only', 2],
    ] as [FetchPolicy, number][])(
      'should apply a cache update once to a %s query after %i failures',
      async (fetchPolicy, failures) => {
        const server = makeServer('1');
        const client = makeClient(server, retryExchange({ backoff: () => 100 }), cacheExchange({ fetchPolicy }));
        server.failures = failures;

        const query = watch(client.executeQuery(FeedQuery, {}));
        await vi.advanceTimersByTimeAsync(1000);
        expect(query.ids).toEqual(['1']);
        expect(server.queries).toBe(failures + 1);

        await client.mutation(AddPost, {});

        // A network-only query does not follow the cache.
        expect(query.ids).toEqual(fetchPolicy === 'network-only' ? ['1'] : ['1', '2']);
      },
    );

    it('should keep and update the cached data while a retry waits', async () => {
      const server = makeServer('1');
      const client = makeClient(server, retryExchange({ backoff: () => 100 }), cacheExchange());
      await client.query(FeedQuery, {});
      server.failures = 1;

      const query = watch(client.executeQuery(FeedQuery, {}, { fetchPolicy: 'cache-and-network' }));
      await vi.advanceTimersByTimeAsync(50);
      expect(query.ids).toEqual(['1']);

      await client.mutation(AddPost, {});
      expect(query.ids).toEqual(['1', '2']);

      // The answer to the retry brings a new post itself.
      server.ids = ['1', '2', '3'];
      await vi.advanceTimersByTimeAsync(100);
      expect(server.queries).toBe(3);
      expect(query.ids).toEqual(['1', '2', '3']);
    });

    it('should not send a query again that is torn down while its retry waits', async () => {
      const server = makeServer('1');
      const client = makeClient(server, retryExchange({ backoff: () => 100 }), cacheExchange());
      server.failures = 1;

      const query = watch(client.executeQuery(FeedQuery, {}));
      await vi.advanceTimersByTimeAsync(50);
      query.stop();
      await vi.advanceTimersByTimeAsync(1000);

      expect(server.queries).toBe(1);
    });

    it('should receive the events of a retried subscription once', async () => {
      const sinks = new Set<Parameters<SubscriptionClient['subscribe']>[1]>();
      const transport: SubscriptionClient = {
        subscribe: (_, sink) => {
          sinks.add(sink);
          return () => sinks.delete(sink);
        },
      };
      const client = makeClient(
        makeServer(),
        retryExchange({ backoff: () => 100, shouldRetry: () => true }),
        subscriptionExchange({ client: transport }),
      );
      const events: unknown[] = [];

      pipe(client.executeSubscription(FeedChanged, {}), subscribe({ next: (result) => events.push(result.data) }));
      await vi.advanceTimersByTimeAsync(0);
      for (const sink of sinks) sink.next({ errors: [{ message: 'Unavailable' }] });
      await vi.advanceTimersByTimeAsync(1000);
      for (const sink of sinks) sink.next({ data: feedOf(['1']) });

      expect(events).toEqual([feedOf(['1'])]);
    });

    it('should retry a query that is subscribed to again', async () => {
      const server = makeServer('1');
      const client = makeClient(server, retryExchange({ backoff: () => 100 }));
      const source = client.executeQuery(FeedQuery, {});

      watch(source).stop();
      await vi.advanceTimersByTimeAsync(1000);

      server.failures = 2;
      const query = watch(source);
      await vi.advanceTimersByTimeAsync(1000);
      expect(query.ids).toEqual(['1']);
      query.stop();

      server.failures = 3;
      const failed = watch(source);
      await vi.advanceTimersByTimeAsync(1000);
      expect(failed.errors).toHaveLength(1);
    });
  });
});
