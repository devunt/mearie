import { describe, it, expect, vi } from 'vitest';
import { act } from 'react';
import type { Artifact, Client, OperationResult } from '@mearie/core';
import { AggregatedError, cacheExchange, Client as MearieClient, GraphQLError, stringify } from '@mearie/core';
import { fromValue, makeSubject, pipe, subscribe } from '@mearie/core/stream';
import { useMutation } from './use-mutation.ts';
import { useQuery } from './use-query.ts';
import {
  createMockClient,
  createSyncMockClient,
  renderHook,
  renderHookWithProps,
  mockQuery,
  makeResult,
} from './test-utils.ts';

type MockQueryWithVars = Artifact<'query', string, unknown, { id: string }>;
type MockQueryWithDate = Artifact<'query', string, unknown, { from: Date }>;
type MockQueryWithBigInt = Artifact<'query', string, unknown, { id: bigint }>;
type MockQueryWithIds = Artifact<'query', string, unknown, { ids: string[] }>;
type MockNamedQuery = Artifact<'query', string, { id: string; name: string }, { id: string }>;

describe('useQuery', () => {
  it('should transition from loading to data', () => {
    const { client, subjects } = createMockClient();
    const { result, unmount } = renderHook(() => useQuery(mockQuery), client);

    expect(result.current.loading).toBe(true);
    expect(result.current.data).toBeUndefined();

    act(() => {
      subjects.query.next(makeResult({ id: '1', name: 'Alice' }));
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.data).toEqual({ id: '1', name: 'Alice' });
    expect(result.current.error).toBeUndefined();
    unmount();
  });

  it('should handle errors', () => {
    const { client, subjects } = createMockClient();
    const { result, unmount } = renderHook(() => useQuery(mockQuery), client);

    act(() => {
      subjects.query.next(makeResult(undefined, { errors: [{ message: 'Not found' }] }));
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeInstanceOf(AggregatedError);
    expect(result.current.error!.errors[0]!.message).toBe('Not found');
    unmount();
  });

  it('should not execute when skip is true', () => {
    const { client } = createMockClient();
    const { result, unmount } = renderHook(() => useQuery(mockQuery, undefined, { skip: true }), client);

    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).not.toHaveBeenCalled();
    unmount();
  });

  it('should use initialData immediately', () => {
    const { client } = createMockClient();
    const initialData = { id: '1', name: 'Prefetched' };
    const { result, unmount } = renderHook(() => useQuery(mockQuery, undefined, { initialData }), client);

    expect(result.current.data).toEqual(initialData);
    expect(result.current.loading).toBe(false);
    unmount();
  });

  it('should go back to loading, or to initialData, when the cache is cleared', () => {
    for (const initialData of [undefined, { id: '1', name: 'Prefetched' }]) {
      const { client, subjects } = createMockClient();
      const { result, unmount } = renderHook(() => useQuery(mockQuery, undefined, { initialData }), client);
      act(() => {
        subjects.query.next(makeResult({ id: '1', name: 'Alice' }));
      });

      act(() => {
        subjects.query.next(makeResult(undefined, { metadata: { cache: { cleared: true } } }));
      });

      expect(result.current.data).toEqual(initialData);
      expect(result.current.loading).toBe(!initialData);
      unmount();
    }
  });

  it('should update data after initialData when fetch completes', () => {
    const { client, subjects } = createMockClient();
    const initialData = { id: '1', name: 'Prefetched' };
    const { result, unmount } = renderHook(() => useQuery(mockQuery, undefined, { initialData }), client);

    expect(result.current.data).toEqual(initialData);
    expect(result.current.loading).toBe(false);

    act(() => {
      subjects.query.next(makeResult({ id: '1', name: 'Updated' }));
    });

    expect(result.current.data).toEqual({ id: '1', name: 'Updated' });
    expect(result.current.loading).toBe(false);
    unmount();
  });

  it('should re-execute on refetch', () => {
    const { client, subjects } = createMockClient();
    const { result, unmount } = renderHook(() => useQuery(mockQuery), client);

    act(() => {
      subjects.query.next(makeResult({ id: '1' }));
    });

    expect(result.current.data).toEqual({ id: '1' });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.refetch();
    });

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(true);
    unmount();
  });

  it('should unsubscribe on unmount', () => {
    const { client, subjects } = createMockClient();
    const { result, unmount } = renderHook(() => useQuery(mockQuery), client);

    act(() => {
      subjects.query.next(makeResult({ id: '1' }));
    });

    unmount();

    act(() => {
      subjects.query.next(makeResult({ id: '2' }));
    });

    expect(result.current.data).toEqual({ id: '1' });
  });

  it('should update data on multiple results', () => {
    const { client, subjects } = createMockClient();
    const { result, unmount } = renderHook(() => useQuery(mockQuery), client);

    act(() => {
      subjects.query.next(makeResult({ id: '1', name: 'First' }));
    });

    expect(result.current.data).toEqual({ id: '1', name: 'First' });

    act(() => {
      subjects.query.next(makeResult({ id: '1', name: 'Second' }));
    });

    expect(result.current.data).toEqual({ id: '1', name: 'Second' });
    unmount();
  });

  it('should apply patch-based updates', () => {
    const { client, subjects } = createMockClient();
    const { result, unmount } = renderHook(() => useQuery(mockQuery), client);

    act(() => {
      subjects.query.next(makeResult({ id: '1', name: 'Alice' }));
    });

    expect(result.current.data).toEqual({ id: '1', name: 'Alice' });

    act(() => {
      subjects.query.next(
        makeResult(undefined, {
          metadata: {
            cache: {
              patches: [{ type: 'set', path: ['name'], value: 'Bob' }],
            },
          },
        }),
      );
    });

    expect(result.current.data).toEqual({ id: '1', name: 'Bob' });
    unmount();
  });

  it('should expose metadata', () => {
    const { client, subjects } = createMockClient();
    const { result, unmount } = renderHook(() => useQuery(mockQuery), client);

    const testMetadata = { cache: { stale: true } };
    act(() => {
      subjects.query.next(makeResult({ id: '1' }, { metadata: testMetadata }));
    });

    expect(result.current.metadata).toEqual(testMetadata);
    unmount();
  });
});

describe('useQuery data ownership', () => {
  it('resets data in the same render when variables change', () => {
    const { client, subjects } = createMockClient();
    const { result, rerender, unmount } = renderHookWithProps(
      (props: { id: string }) => useQuery(mockQuery as MockQueryWithVars, { id: props.id }),
      { id: 'a' },
      client,
    );

    act(() => subjects.query.next(makeResult({ id: 'a', name: 'first' })));
    expect(result.current.data).toEqual({ id: 'a', name: 'first' });

    rerender({ id: 'b' });

    expect(result.current.data).toBeUndefined();
    expect(result.current.loading).toBe(true);
    expect(result.current.previousData).toEqual({ id: 'a', name: 'first' });

    act(() => subjects.query.next(makeResult({ id: 'b', name: 'second' })));
    expect(result.current.data).toEqual({ id: 'b', name: 'second' });
    expect(result.current.previousData).toEqual({ id: 'a', name: 'first' });
    unmount();
  });

  it('settles synchronously before paint on a synchronous source', () => {
    const executeQuery = vi.fn((_q: unknown, variables: unknown) =>
      fromValue(makeResult({ echo: stringify(variables) })),
    );
    const client = { executeQuery } as unknown as Client;
    const { result, rerender, unmount } = renderHookWithProps(
      (props: { id: string }) => useQuery(mockQuery as MockQueryWithVars, { id: props.id }),
      { id: 'a' },
      client,
    );

    expect(result.current.data).toEqual({ echo: stringify({ id: 'a' }) });

    rerender({ id: 'b' });

    expect(result.current.data).toEqual({ echo: stringify({ id: 'b' }) });
    expect(result.current.loading).toBe(false);
    unmount();
  });

  it('runs again when only a date in the variables changes', () => {
    const executeQuery = vi.fn((_q: unknown, variables: { from: Date }) =>
      fromValue(makeResult({ since: variables.from.toISOString() })),
    );
    const client = { executeQuery } as unknown as Client;
    const { result, rerender, unmount } = renderHookWithProps(
      (props: { from: string }) => useQuery(mockQuery as MockQueryWithDate, { from: new Date(props.from) }),
      { from: '2026-01-01' },
      client,
    );

    rerender({ from: '2026-01-01' });
    expect(executeQuery).toHaveBeenCalledTimes(1);

    rerender({ from: '2026-02-01' });
    expect(result.current.data).toEqual({ since: '2026-02-01T00:00:00.000Z' });
    unmount();
  });

  it('runs with a bigint in the variables, and again when it changes', () => {
    const executeQuery = vi.fn((_q: unknown, variables: { id: bigint }) =>
      fromValue(makeResult({ id: String(variables.id) })),
    );
    const client = { executeQuery } as unknown as Client;
    const { result, rerender, unmount } = renderHookWithProps(
      (props: { id: bigint }) => useQuery(mockQuery as MockQueryWithBigInt, { id: props.id }),
      { id: 1n },
      client,
    );

    expect(result.current.data).toEqual({ id: '1' });

    rerender({ id: 1n });
    expect(executeQuery).toHaveBeenCalledTimes(1);

    rerender({ id: 2n });
    expect(result.current.data).toEqual({ id: '2' });
    unmount();
  });

  it('resets when variables changed under skip', () => {
    const { client, subjects } = createMockClient();
    const { result, rerender, unmount } = renderHookWithProps(
      (props: { id: string; skip: boolean }) =>
        useQuery(mockQuery as MockQueryWithVars, { id: props.id }, { skip: props.skip }),
      { id: 'a', skip: false },
      client,
    );

    act(() => subjects.query.next(makeResult({ id: 'a' })));
    expect(result.current.data).toEqual({ id: 'a' });

    rerender({ id: 'a', skip: true });
    expect(result.current.data).toEqual({ id: 'a' });
    expect(result.current.loading).toBe(false);

    rerender({ id: 'b', skip: true });
    expect(result.current.data).toBeUndefined();
    expect(result.current.loading).toBe(false);
    expect(result.current.previousData).toEqual({ id: 'a' });
    unmount();
  });

  it('attributes fresh initialData to the new key on variable change', () => {
    const { client } = createMockClient();
    const seen: string[] = [];
    const { result, rerender, unmount } = renderHookWithProps(
      (props: { id: string; initialData: { id: string; name: string } }) => {
        const query = useQuery(mockQuery as MockNamedQuery, { id: props.id }, { initialData: props.initialData });
        seen.push(query.data.name);
        return query;
      },
      { id: 'a', initialData: { id: 'a', name: 'first' } },
      client,
    );

    expect(result.current.data).toEqual({ id: 'a', name: 'first' });
    expect(result.current.loading).toBe(false);

    const before = seen.length;
    rerender({ id: 'b', initialData: { id: 'b', name: 'second' } });

    expect(result.current.data).toEqual({ id: 'b', name: 'second' });
    expect(result.current.loading).toBe(false);
    expect(result.current.previousData).toEqual({ id: 'a', name: 'first' });
    expect(seen.slice(before).length).toBeGreaterThan(0);
    expect(seen.slice(before).every((name) => name === 'second')).toBe(true);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('warns when the same initialData reference is reused across keys', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client } = createMockClient();
    const shared = { id: 'a', name: 'first' };
    const { rerender, unmount } = renderHookWithProps(
      (props: { id: string }) => useQuery(mockQuery as MockNamedQuery, { id: props.id }, { initialData: shared }),
      { id: 'a' },
      client,
    );

    rerender({ id: 'b' });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('[mearie]');
    expect(warn.mock.calls[0]?.[0]).toContain('initialData');
    warn.mockRestore();
    unmount();
  });
});

describe('useQuery modal reopen regression', () => {
  it('never shows the previous key data when reactivated with a different warmed key', () => {
    const { client } = createSyncMockClient({
      [stringify({ ids: ['a'] })]: makeResult({ items: [{ id: 'a', secret: 'alpha' }] }),
      [stringify({ ids: ['b'] })]: makeResult({ items: [{ id: 'b', secret: null }] }),
    });

    const seen: unknown[] = [];
    const { result, rerender, unmount } = renderHookWithProps(
      (props: { ids: string[] }) => {
        const query = useQuery(mockQuery as MockQueryWithIds, { ids: props.ids }, { skip: props.ids.length === 0 });
        seen.push(query.data);
        return query;
      },
      { ids: ['a'] },
      client,
    );

    expect(result.current.data).toEqual({ items: [{ id: 'a', secret: 'alpha' }] });

    // close: skip + variables reset in one change
    rerender({ ids: [] });
    expect(result.current.data).toBeUndefined();
    expect(result.current.loading).toBe(false);

    // reopen with a different key
    const before = seen.length;
    rerender({ ids: ['b'] });

    expect(result.current.data).toEqual({ items: [{ id: 'b', secret: null }] });
    expect(result.current.loading).toBe(false);
    expect(seen.slice(before)).not.toContainEqual({ items: [{ id: 'a', secret: 'alpha' }] });
    unmount();
  });
});

describe('useQuery with the cache', () => {
  it('should mark data that a failed mutation took away as stale until the refetched data arrives', async () => {
    const network = makeSubject<OperationResult>();
    const requests: Extract<OperationResult['operation'], { variant: 'request' }>[] = [];
    const client = new MearieClient({
      schema: { entities: { User: { keyFields: ['id'] } }, inputs: {}, scalars: {} },
      exchanges: [
        cacheExchange(),
        () => ({
          name: 'http',
          io: (ops$) => {
            pipe(ops$, subscribe({ next: (op) => void (op.variant === 'request' && requests.push(op)) }));
            return network.source;
          },
        }),
      ],
    });
    const reply = (name: string, result: Partial<OperationResult>) => {
      const operation = requests.findLast((op) => op.artifact.name === name)!;
      network.next({ operation, ...result } as OperationResult);
    };

    const field = (name: string) => ({ kind: 'Field' as const, name, type: 'String' });
    const user = (...names: string[]) => [
      { ...field('user'), type: 'User', selections: ['__typename', 'id', ...names].map((name) => field(name)) },
    ];
    const query: Artifact<'query'> = { kind: 'query', name: 'GetUser', body: '', selections: user('name', 'email') };
    const setName: Artifact<'mutation'> = { kind: 'mutation', name: 'SetName', body: '', selections: user('name') };
    const setEmail: Artifact<'mutation'> = { kind: 'mutation', name: 'SetEmail', body: '', selections: user('email') };
    const ann = { user: { __typename: 'User', id: '1', name: 'Ann', email: 'ann@example.com' } };
    const bob = (email: string) => ({ user: { __typename: 'User', id: '2', name: 'Bob', email } });

    const { result, unmount } = renderHook(() => ({ query: useQuery(query), setEmail: useMutation(setEmail) }), client);
    const state = () => {
      const { data, loading, error, metadata } = result.current.query;
      return { data, loading, error, stale: metadata?.cache?.stale ?? false };
    };
    act(() => reply('GetUser', { data: ann }));

    // The query waits for the email of the new user, which only the optimistic response has.
    act(() => {
      pipe(client.executeMutation(setName, {}), subscribe({ next: () => {} }));
      reply('SetName', { data: { user: { __typename: 'User', id: '2', name: 'Bob' } } });
    });
    expect(state()).toEqual({ data: ann, loading: false, error: undefined, stale: false });

    let mutated: Promise<unknown>;
    act(() => {
      const optimisticResponse = { user: { __typename: 'User', id: '2', email: 'optimistic' } } as never;
      const options = { metadata: { cache: { optimisticResponse } } };
      mutated = result.current.setEmail[0](undefined, options).catch((error: unknown) => error);
    });
    expect(state()).toEqual({ data: bob('optimistic'), loading: false, error: undefined, stale: false });

    await act(async () => {
      reply('SetEmail', { errors: [new GraphQLError('Not allowed')] });
      await mutated;
    });
    expect(result.current.setEmail[1].error).toBeInstanceOf(AggregatedError);
    expect(state()).toEqual({ data: bob('optimistic'), loading: false, error: undefined, stale: true });
    expect(requests.map((op) => op.artifact.name)).toEqual(['GetUser', 'SetName', 'SetEmail', 'GetUser']);

    act(() => reply('GetUser', { data: bob('bob@example.com') }));
    expect(state()).toEqual({ data: bob('bob@example.com'), loading: false, error: undefined, stale: false });
    unmount();
  });
});
