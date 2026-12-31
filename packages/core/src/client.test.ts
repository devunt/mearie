import { describe, it, expect, vi } from 'vitest';
import type { Artifact, Selection } from '@mearie/shared';
import type { Exchange, Operation, OperationResult } from './exchange.ts';
import { createClient } from './client.ts';
import { cacheExchange } from './exchanges/cache.ts';
import { dedupExchange } from './exchanges/dedup.ts';
import { AggregatedError, GraphQLError, ExchangeError } from './errors.ts';
import { pipe } from './stream/pipe.ts';
import { filter } from './stream/operators/filter.ts';
import { tap } from './stream/operators/tap.ts';
import { fromPromise } from './stream/sources/from-promise.ts';
import { mergeMap } from './stream/operators/merge-map.ts';
import { subscribe } from './stream/sinks/subscribe.ts';
import { makeSubject } from './stream/sources/make-subject.ts';

const testSchema = {
  entities: {},
  inputs: {},
  scalars: {},
};

const makeArtifact = <K extends 'query' | 'mutation'>(
  kind: K,
  name = 'Test',
  selections: readonly Selection[] = [],
): Artifact<K, string, unknown, undefined> => ({
  kind,
  name,
  body: `${kind} { test }`,
  selections,
});

const makeMockExchange = (handler: (op: Operation) => Partial<OperationResult>): Exchange => {
  return () => ({
    name: 'mock',
    io: (ops$) =>
      pipe(
        ops$,
        filter((op) => op.variant === 'request'),
        mergeMap((op) =>
          fromPromise(
            Promise.resolve({
              operation: op,
              ...handler(op),
            } as OperationResult),
          ),
        ),
      ),
  });
};

const makeDelayedMockExchange = (handler: (op: Operation) => Partial<OperationResult>, delayMs: number): Exchange => {
  return () => ({
    name: 'mock',
    io: (ops$) =>
      pipe(
        ops$,
        filter((op) => op.variant === 'request'),
        mergeMap((op) =>
          fromPromise(
            new Promise<OperationResult>((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    operation: op,
                    ...handler(op),
                  } as OperationResult),
                delayMs,
              ),
            ),
          ),
        ),
      ),
  });
};

describe('Client.query()', () => {
  it('should return data on success', async () => {
    const exchange = makeMockExchange(() => ({
      data: { user: { id: '1', name: 'John' } },
    }));

    const client = createClient({
      schema: testSchema,
      exchanges: [exchange],
    });

    const query = makeArtifact('query', 'GetUser', [
      {
        kind: 'Field',
        name: 'user',
        type: 'User',
        selections: [
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'Field', name: 'name', type: 'String' },
        ],
      },
    ]);
    const data = await client.query(query);

    expect(data).toEqual({ user: { id: '1', name: 'John' } });
  });

  it('should throw AggregatedError on GraphQL errors', async () => {
    const exchange = makeMockExchange(() => ({
      errors: [new GraphQLError('Not found')],
    }));

    const client = createClient({
      schema: testSchema,
      exchanges: [exchange],
    });

    const query = makeArtifact('query', 'GetUser');

    await expect(client.query(query)).rejects.toThrow(AggregatedError);
  });

  it('should throw AggregatedError on network errors', async () => {
    const exchange = makeMockExchange(() => ({
      errors: [new ExchangeError('Network error', { exchangeName: 'http' })],
    }));

    const client = createClient({
      schema: testSchema,
      exchanges: [exchange],
    });

    const query = makeArtifact('query', 'GetUser');

    await expect(client.query(query)).rejects.toThrow(AggregatedError);
  });

  it('should attach fetchPolicy to query operation metadata', async () => {
    const operations: Operation[] = [];
    const exchange = makeMockExchange((op) => {
      operations.push(op);
      return { data: { test: true } };
    });

    const client = createClient({
      schema: testSchema,
      exchanges: [exchange],
    });

    const query = makeArtifact('query', 'GetUser');

    await client.query(query, undefined, {
      fetchPolicy: 'network-only',
      metadata: { traceId: 'query-1' },
    });

    expect(operations[0]!.metadata).toMatchObject({
      traceId: 'query-1',
      cache: { fetchPolicy: 'network-only' },
    });
  });

  it('should attach fetchPolicy to executeQuery operation metadata', async () => {
    const operations: Operation[] = [];
    const exchange = makeMockExchange((op) => {
      operations.push(op);
      return { data: { test: true } };
    });

    const client = createClient({
      schema: testSchema,
      exchanges: [exchange],
    });

    const query = makeArtifact('query', 'GetUser');

    let unsubscribe: (() => void) | undefined;
    await new Promise<void>((resolve) => {
      unsubscribe = pipe(
        client.executeQuery(query, undefined, {
          fetchPolicy: 'cache-and-network',
          metadata: { traceId: 'execute-query-1' },
        }),
        subscribe({
          next: () => resolve(),
        }),
      );
    });
    unsubscribe?.();

    expect(operations[0]!.metadata).toMatchObject({
      traceId: 'execute-query-1',
      cache: { fetchPolicy: 'cache-and-network' },
    });
  });
});

describe('variables with dates', () => {
  const query: Artifact<'query'> = {
    kind: 'query',
    name: 'Events',
    body: '',
    selections: [{ kind: 'Field', name: 'events', type: 'String', args: { from: { kind: 'variable', name: 'from' } } }],
    variableDefs: [],
  };
  const january = { from: new Date('2026-01-01') };
  const february = { from: new Date('2026-02-01') };

  const setup = (...exchanges: Exchange[]) =>
    createClient({
      schema: { entities: {}, inputs: {}, scalars: {} },
      exchanges: [
        ...exchanges,
        () => ({
          name: 'server',
          io: (ops$) =>
            pipe(
              ops$,
              filter((op) => op.variant === 'request'),
              mergeMap((operation) => {
                const { from } = operation.variables as { from: Date };
                return fromPromise(Promise.resolve({ operation, data: { events: `since ${from.toISOString()}` } }));
              }),
            ),
        }),
      ],
    });

  it('should not answer a query from the cache of another date', async () => {
    const client = setup(cacheExchange());

    await client.query(query, january);

    expect(await client.query(query, february)).toEqual({ events: 'since 2026-02-01T00:00:00.000Z' });
  });

  it('should not share a request between queries for different dates', async () => {
    const client = setup(dedupExchange());

    const results = await Promise.all([client.query(query, january), client.query(query, february)]);

    expect(results).toEqual([
      { events: 'since 2026-01-01T00:00:00.000Z' },
      { events: 'since 2026-02-01T00:00:00.000Z' },
    ]);
  });
});

describe('variables with a bigint', () => {
  const query: Artifact<'query'> = {
    kind: 'query',
    name: 'Account',
    body: '',
    selections: [{ kind: 'Field', name: 'account', type: 'String', args: { id: { kind: 'variable', name: 'id' } } }],
    variableDefs: [],
  };

  const setup = (...exchanges: Exchange[]) =>
    createClient({
      schema: { entities: {}, inputs: {}, scalars: {} },
      exchanges: [
        ...exchanges,
        () => ({
          name: 'server',
          io: (ops$) =>
            pipe(
              ops$,
              filter((op) => op.variant === 'request'),
              mergeMap((operation) => {
                const { id } = operation.variables as { id: unknown };
                return fromPromise(Promise.resolve({ operation, data: { account: `${typeof id} ${String(id)}` } }));
              }),
            ),
        }),
      ],
    });

  it('should cache the data of each value', async () => {
    const client = setup(cacheExchange());

    expect(await client.query(query, { id: 1n })).toEqual({ account: 'bigint 1' });
    expect(await client.query(query, { id: 2n })).toEqual({ account: 'bigint 2' });
    expect(await client.query(query, { id: 1 })).toEqual({ account: 'number 1' });
    expect(await client.query(query, { id: 1n }, { fetchPolicy: 'cache-only' })).toEqual({ account: 'bigint 1' });
  });

  it('should not share a request between queries for different values', async () => {
    const client = setup(dedupExchange());

    const results = await Promise.all([
      client.query(query, { id: 1n }),
      client.query(query, { id: 2n }),
      client.query(query, { id: '1' }),
    ]);

    expect(results).toEqual([{ account: 'bigint 1' }, { account: 'bigint 2' }, { account: 'string 1' }]);
  });
});

describe('Client.mutation()', () => {
  it('should return data on success', async () => {
    const exchange = makeMockExchange(() => ({
      data: { createUser: { id: '2', name: 'Jane' } },
    }));

    const client = createClient({
      schema: testSchema,
      exchanges: [exchange],
    });

    const mutation = makeArtifact('mutation', 'CreateUser', [
      {
        kind: 'Field',
        name: 'createUser',
        type: 'User',
        selections: [
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'Field', name: 'name', type: 'String' },
        ],
      },
    ]);
    const data = await client.mutation(mutation);

    expect(data).toEqual({ createUser: { id: '2', name: 'Jane' } });
  });

  it('should throw AggregatedError on GraphQL errors', async () => {
    const exchange = makeMockExchange(() => ({
      errors: [new GraphQLError('Validation failed')],
    }));

    const client = createClient({
      schema: testSchema,
      exchanges: [exchange],
    });

    const mutation = makeArtifact('mutation', 'CreateUser');

    await expect(client.mutation(mutation)).rejects.toThrow(AggregatedError);
  });

  it('should throw AggregatedError on network errors', async () => {
    const exchange = makeMockExchange(() => ({
      errors: [new ExchangeError('HTTP 500: Internal Server Error', { exchangeName: 'http' })],
    }));

    const client = createClient({
      schema: testSchema,
      exchanges: [exchange],
    });

    const mutation = makeArtifact('mutation', 'CreateUser');

    await expect(client.mutation(mutation)).rejects.toThrow(AggregatedError);
  });
});

describe('AbortSignal support', () => {
  describe('executeQuery / executeMutation with signal', () => {
    it('should complete stream and send teardown to exchange when signal aborts', async () => {
      const teardownSpy = vi.fn();

      const exchange: Exchange = () => ({
        name: 'mock',
        io: (ops$) =>
          pipe(
            ops$,
            tap((op) => {
              if (op.variant === 'teardown') teardownSpy(op.key);
            }),
            filter((op) => op.variant === 'request'),
            mergeMap((op) =>
              fromPromise(
                new Promise<OperationResult>((resolve) =>
                  setTimeout(() => resolve({ operation: op, data: { test: true } } as OperationResult), 100),
                ),
              ),
            ),
          ),
      });

      const client = createClient({ schema: testSchema, exchanges: [exchange] });
      const query = makeArtifact('query', 'GetUser');
      const controller = new AbortController();

      const values: OperationResult[] = [];
      let completed = false;

      pipe(
        client.executeQuery(query, undefined, { signal: controller.signal }),
        subscribe({
          next(value) {
            values.push(value);
          },
          complete() {
            completed = true;
          },
        }),
      );

      controller.abort();

      await new Promise((r) => setTimeout(r, 10));

      expect(completed).toBe(true);
      expect(values).toHaveLength(0);
      expect(teardownSpy).toHaveBeenCalled();
    });

    it('should complete immediately when signal is already aborted', async () => {
      const exchange = makeMockExchange(() => ({
        data: { test: true },
      }));

      const client = createClient({ schema: testSchema, exchanges: [exchange] });
      const query = makeArtifact('query', 'GetUser');

      const controller = new AbortController();
      controller.abort();

      let completed = false;
      const values: OperationResult[] = [];

      pipe(
        client.executeQuery(query, undefined, { signal: controller.signal }),
        subscribe({
          next(value) {
            values.push(value);
          },
          complete() {
            completed = true;
          },
        }),
      );

      await new Promise((r) => setTimeout(r, 10));

      expect(completed).toBe(true);
      expect(values).toHaveLength(0);
    });

    it.each(['query', 'mutation'] as const)('should not send a %s whose signal is already aborted', (kind) => {
      const sent: string[] = [];
      const client = createClient({
        schema: testSchema,
        exchanges: [
          () => ({
            name: 'server',
            io: (ops$) => {
              pipe(ops$, subscribe({ next: (operation) => void sent.push(operation.variant) }));
              return makeSubject<OperationResult>().source;
            },
          }),
        ],
      });
      const signal = AbortSignal.abort();
      const complete = vi.fn();

      const source =
        kind === 'query'
          ? client.executeQuery(makeArtifact('query', 'GetUser'), undefined, { signal })
          : client.executeMutation(makeArtifact('mutation', 'SetUser'), undefined, { signal });
      pipe(source, subscribe({ complete }));

      expect(sent).not.toContain('request');
      expect(complete).toHaveBeenCalledTimes(1);
    });

    it('should work normally without signal (regression)', async () => {
      const exchange = makeMockExchange(() => ({
        data: { user: { id: '1' } },
      }));

      const client = createClient({ schema: testSchema, exchanges: [exchange] });
      const query = makeArtifact('query', 'GetUser');

      const data = await client.query(query);
      expect(data).toEqual({ user: { id: '1' } });
    });
  });

  describe('query() promise with signal', () => {
    it('should reject with abort reason when aborted before response', async () => {
      const exchange = makeDelayedMockExchange(() => ({ data: { test: true } }), 100);
      const client = createClient({ schema: testSchema, exchanges: [exchange] });
      const query = makeArtifact('query', 'GetUser');

      const controller = new AbortController();
      const promise = client.query(query, undefined, { signal: controller.signal });

      controller.abort();

      await expect(promise).rejects.toBeDefined();
    });

    it('should throw immediately when signal is already aborted', async () => {
      const exchange = makeMockExchange(() => ({ data: { test: true } }));
      const client = createClient({ schema: testSchema, exchanges: [exchange] });
      const query = makeArtifact('query', 'GetUser');

      const controller = new AbortController();
      controller.abort();

      await expect(client.query(query, undefined, { signal: controller.signal })).rejects.toBeDefined();
    });
  });

  describe('mutation() promise with signal', () => {
    it('should reject with abort reason when aborted before response', async () => {
      const exchange = makeDelayedMockExchange(() => ({ data: { test: true } }), 100);
      const client = createClient({ schema: testSchema, exchanges: [exchange] });
      const mutation = makeArtifact('mutation', 'CreateUser');

      const controller = new AbortController();
      const promise = client.mutation(mutation, undefined, { signal: controller.signal });

      controller.abort();

      await expect(promise).rejects.toBeDefined();
    });

    it('should throw immediately when signal is already aborted', async () => {
      const exchange = makeMockExchange(() => ({ data: { test: true } }));
      const client = createClient({ schema: testSchema, exchanges: [exchange] });
      const mutation = makeArtifact('mutation', 'CreateUser');

      const controller = new AbortController();
      controller.abort();

      await expect(client.mutation(mutation, undefined, { signal: controller.signal })).rejects.toBeDefined();
    });
  });
});
