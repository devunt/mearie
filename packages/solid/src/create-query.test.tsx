import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  Errored,
  Loading,
  Show,
  action,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  createStore,
  flush,
  isPending,
  type Accessor,
} from 'solid-js';
import { render, type JSX } from '@solidjs/web';
import type {
  Artifact,
  Client,
  DataOf,
  Exchange,
  FetchPolicy,
  MutationOptions,
  OperationResult,
  VariablesOf,
} from '@mearie/core';
import { AggregatedError, GraphQLError, cacheExchange, dedupExchange, isExchangeError, stringify } from '@mearie/core';
import { fromValue, pipe, subscribe, tap } from '@mearie/core/stream';
import { ClientProvider } from './client-provider.ts';
import { createQuery, type CreateQueryOptions, type Query } from './create-query.ts';
import { answerUser } from './ssr-fixtures.tsx';
import { GetCredits, GetRequiredUser, GetUser, GetUserLikes, LikeUser, Money, SearchCredits } from './test-schema.ts';
import { createMockClient, createTestClient, makeResult, mockQuery, renderPrimitive, tick } from './test-utils.tsx';

type MockQueryWithVars = Artifact<'query', string, unknown, { id: string }>;
type MockQueryWithIds = Artifact<'query', string, unknown, { ids: string[] }>;
type MockNamedQuery = Artifact<'query', string, { id: string; name: string }, { id: string }>;
type Resolve = Parameters<typeof createTestClient>[0]['resolve'];
type RequestOperation = Parameters<Resolve>[0];

let cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

const createSyncClient = (resultsByVariables: Record<string, OperationResult>) => {
  const executeQuery = vi.fn((_artifact: unknown, variables: unknown) =>
    fromValue(resultsByVariables[stringify(variables)]!),
  );
  const client = { executeQuery, maybeExtension: () => {} } as unknown as Client;
  return { client, executeQuery };
};

const withCache = (http: Exchange): Exchange[] => [cacheExchange(), http];
const withoutCache = (http: Exchange): Exchange[] => [http];
const withDedup = (http: Exchange): Exchange[] => [dedupExchange(), cacheExchange(), http];

/** A client whose requests wait until the test answers them, the oldest one first. */
const createServer = (exchanges: (http: Exchange) => Exchange[] = withCache) => {
  /** What the server holds for every user. */
  const user: { name?: string; likes: number } = { likes: 1 };
  const waiting: { operation: RequestOperation; answer: PromiseWithResolvers<OperationResult> }[] = [];

  const { client, requests } = createTestClient({
    exchanges,
    resolve: (operation) => {
      const answer = Promise.withResolvers<OperationResult>();
      waiting.push({ operation, answer });
      return answer.promise;
    },
  });

  const next = async () => {
    // `dedupExchange` holds a request back for a turn of the event loop.
    for (let i = 0; i < 3 && waiting.length === 0; i += 1) await tick();

    const request = waiting.shift();
    if (!request) throw new Error('No request is waiting for an answer');
    return request;
  };

  const respond = async (data?: unknown): Promise<void> => {
    const { operation, answer } = await next();
    answer.resolve(data === undefined ? answerUser(operation, user) : { operation, data });
    await tick();
  };

  const fail = async (message = 'Offline'): Promise<void> => {
    const { answer } = await next();
    answer.reject(new Error(message));
    await tick();
  };

  /** Sends a query past the component, for example to fill the cache. */
  const query = async <T extends Artifact<'query'>>(artifact: T, variables: VariablesOf<T>, data?: DataOf<T>) => {
    const answered = client.query(artifact as Artifact<'query'>, variables, { fetchPolicy: 'network-only' });
    await respond(data);
    await answered;
    await tick();
  };

  /** Sends a mutation that gives the user one more like. */
  const like = async (id: string, options?: MutationOptions<typeof LikeUser>) => {
    const answered = client.mutation(LikeUser, { id }, options);
    user.likes += 1;
    await respond();
    await answered;
    await tick();
  };

  return { client, requests, user, waiting, next, respond, fail, query, like };
};

type Page<T extends Artifact<'query'>, TData = DataOf<T>> = {
  root: HTMLElement;
  query: Query<T, TData>;
  reset: () => void;
  error: unknown;
  dispose: () => void;
};

/** Renders a query between `<Errored>` and `<Loading>`. `<Loading>` is the inner one unless told otherwise. */
const openPage = <T extends Artifact<'query'>, TData>(
  client: Client,
  create: () => Query<T, TData>,
  view: (data: TData) => JSX.Element,
  isLoadingOutside = false,
): Page<T, TData> => {
  const root = document.createElement('div');
  const page = { root } as unknown as Page<T, TData>;

  const View = () => {
    const query = create();
    page.query = query;
    return <p>{view(query.data)}</p>;
  };

  const Failing = (props: { children: JSX.Element }) => (
    <Errored
      fallback={(error, reset) => {
        page.error = error();
        page.reset = reset;
        return <p>failed</p>;
      }}
    >
      {props.children}
    </Errored>
  );
  const Waiting = (props: { children: JSX.Element }) => <Loading fallback={<p>loading</p>}>{props.children}</Loading>;

  page.dispose = render(
    () => (
      <ClientProvider client={client}>
        {isLoadingOutside ? (
          <Waiting>
            <Failing>
              <View />
            </Failing>
          </Waiting>
        ) : (
          <Failing>
            <Waiting>
              <View />
            </Waiting>
          </Failing>
        )}
      </ClientProvider>
    ),
    root,
  );
  cleanups.push(page.dispose);
  flush();

  return page;
};

const showUser = (data: DataOf<typeof GetUser> | undefined): string => {
  if (data === undefined) return 'skipped';
  return data.user === null ? 'no user' : `${data.user.name} likes: ${data.user.likes}`;
};

const openUser = (
  client: Client,
  options?: Accessor<CreateQueryOptions<typeof GetUser>>,
  id: Accessor<string> = () => '1',
) =>
  openPage(
    client,
    () =>
      createQuery(
        GetUser,
        () => ({ id: id() }),
        () => ({ ...options?.() }),
      ),
    showUser,
  );

/** Gives all of the user, unlike `LikeUser`. */
const SaveUser: Artifact<'mutation', 'SaveUser', DataOf<typeof GetUser>, { id: string }> = {
  ...GetUser,
  kind: 'mutation',
  name: 'SaveUser',
};

const createUser = (likes: number, id = '1'): DataOf<typeof GetUser> => ({
  user: { __typename: 'User', id, name: `Name of ${id}`, likes, balance: new Money(100) },
});

describe('createQuery', () => {
  it('shows the fallback until the first result', async () => {
    const { client, subjects } = createMockClient();
    const { root } = openPage(
      client,
      () => createQuery(mockQuery),
      (data) => (data as { name: string }).name,
    );

    expect(root.textContent).toBe('loading');

    subjects.query.next(makeResult({ id: '1', name: 'Alice' }));
    await tick();

    expect(root.textContent).toBe('Alice');
  });

  it('sends an error without data to the error boundary', async () => {
    const { client, subjects } = createMockClient();
    const page = openPage(
      client,
      () => createQuery(mockQuery),
      (data) => (data as { name: string }).name,
    );

    subjects.query.next(makeResult(undefined, { errors: [{ message: 'Not found' }] }));
    await tick();

    expect(page.root.textContent).toBe('failed');
    expect(page.error).toBeInstanceOf(AggregatedError);
    expect((page.error as AggregatedError).errors[0]!.message).toBe('Not found');
  });

  it('should not execute when skip is true', async () => {
    const { client } = createMockClient();
    const { result, dispose } = renderPrimitive(
      () => createQuery(mockQuery, undefined, () => ({ skip: true })),
      client,
    );
    await tick();

    expect(result.current.data).toBeUndefined();
    expect(isPending(() => result.current.data)).toBe(false);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).not.toHaveBeenCalled();
    dispose();
  });

  it('should use initialData immediately', () => {
    const { client } = createMockClient();
    const initialData = { id: '1', name: 'Prefetched' };
    const { result, dispose } = renderPrimitive(
      () => createQuery(mockQuery, undefined, () => ({ initialData })),
      client,
    );

    expect(result.current.data).toEqual(initialData);
    dispose();
  });

  it('should update data after initialData when fetch completes', async () => {
    const { client, subjects } = createMockClient();
    const initialData = { id: '1', name: 'Prefetched' };
    const { result, dispose } = renderPrimitive(
      () => createQuery(mockQuery, undefined, () => ({ initialData })),
      client,
    );

    expect(result.current.data).toEqual(initialData);

    subjects.query.next(makeResult({ id: '1', name: 'Updated' }));
    await tick();

    expect(result.current.data).toEqual({ id: '1', name: 'Updated' });
    dispose();
  });

  it('should unsubscribe on unmount', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createQuery(mockQuery), client);

    subjects.query.next(makeResult({ id: '1' }));
    await tick();

    dispose();

    subjects.query.next(makeResult({ id: '2' }));
    await tick();

    expect(result.current.data).toEqual({ id: '1' });
  });

  it('should update data on multiple results', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createQuery(mockQuery), client);

    subjects.query.next(makeResult({ id: '1', name: 'First' }));
    await tick();

    expect(result.current.data).toEqual({ id: '1', name: 'First' });

    subjects.query.next(makeResult({ id: '1', name: 'Second' }));
    await tick();

    expect(result.current.data).toEqual({ id: '1', name: 'Second' });
    dispose();
  });

  it('should apply patch-based updates', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createQuery(mockQuery), client);

    subjects.query.next(makeResult({ id: '1', name: 'Alice' }));
    await tick();

    expect(result.current.data).toEqual({ id: '1', name: 'Alice' });

    subjects.query.next(
      makeResult(undefined, {
        metadata: {
          cache: {
            patches: [{ type: 'set', path: ['name'], value: 'Bob' }],
          },
        },
      }),
    );
    await tick();

    expect(result.current.data).toEqual({ id: '1', name: 'Bob' });
    dispose();
  });

  it('should expose metadata', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createQuery(mockQuery), client);

    const testMetadata = { cache: { stale: true } };
    subjects.query.next(makeResult({ id: '1' }, { metadata: testMetadata }));
    await tick();

    expect(result.current.metadata).toEqual(testMetadata);
    dispose();
  });

  it('shows cached data without a fallback', async () => {
    const server = createServer();
    await server.query(GetUser, { id: '1' });

    const { root } = openUser(server.client);

    expect(root.textContent).toBe('Name of 1 likes: 1');
    expect(server.requests).toHaveLength(1);
  });

  it.each(['cache-first', 'cache-only'] as const)('shows a null root field as data: %s', async (fetchPolicy) => {
    const server = createServer();
    await server.query(GetUser, { id: '1' }, { user: null });
    const { root, query } = openUser(server.client, () => ({ fetchPolicy }));
    await tick();

    expect(root.textContent).toBe('no user');
    expect(query.data).toEqual({ user: null });
  });
});

describe('createQuery data ownership', () => {
  it('keeps variables and data paired while new variables load', async () => {
    const server = createServer();
    const [id, setId] = createSignal('1');
    const seen: string[] = [];
    const { root, query } = openPage(
      server.client,
      () => {
        const user = createQuery(GetUser, () => ({ id: id() }));
        createEffect(
          () => `${id()}:${user.data.user?.id}`,
          (pair) => void seen.push(pair),
        );
        return user;
      },
      showUser,
    );
    await server.respond();
    expect(isPending(() => query.data)).toBe(false);

    setId('2');
    await tick();

    expect(isPending(() => query.data)).toBe(true);
    expect(root.textContent).toBe('Name of 1 likes: 1');
    expect(query.data.user?.id).toBe('1');

    await server.respond();

    expect(isPending(() => query.data)).toBe(false);
    expect(root.textContent).toBe('Name of 2 likes: 1');
    expect(seen).toEqual(['1:1', '2:2']);
  });

  it.each([
    [
      'a root without an id',
      { user: { id: 'u1', name: 'first' } },
      { user: { id: 'u2', name: 'second' } },
      { user: { id: 'u1', name: 'first' } },
    ],
    [
      'a class scalar',
      { user: { id: 'u1', balance: new Money(1) } },
      { user: { id: 'u1', balance: new Money(2) } },
      { user: { id: 'u1', balance: new Money(1) } },
    ],
  ])('keeps the previous payload untouched while new variables load: %s', async (_name, first, second, firstCopy) => {
    const { client, subjects } = createMockClient();
    const [id, setId] = createSignal('a');
    const { result, dispose } = renderPrimitive(
      () => createQuery(mockQuery as MockQueryWithVars, () => ({ id: id() })),
      client,
    );

    subjects.query.next(makeResult(first));
    await tick();
    expect(result.current.data).toEqual(firstCopy);

    setId('b');
    await tick();
    expect(isPending(() => result.current.data)).toBe(true);
    expect(result.current.data).toEqual(firstCopy);

    subjects.query.next(makeResult(second));
    await tick();
    expect(result.current.data).toEqual(second);
    // The new payload must not be written into the old one, which others may hold too.
    expect(first).toEqual(firstCopy);
    dispose();
  });

  it('carries dates by reference', async () => {
    const { client, subjects } = createMockClient();
    const stamp = new Date('2020-01-01T00:00:00.000Z');
    const { result, dispose } = renderPrimitive(() => createQuery(mockQuery), client);

    subjects.query.next(makeResult({ user: { id: 'u1', createdAt: stamp } }));
    await tick();

    expect((result.current.data as { user: { createdAt: Date } }).user.createdAt).toBe(stamp);
    dispose();
  });

  it('shows new data with no loading frame on a synchronous source', () => {
    const executeQuery = vi.fn((_artifact: unknown, variables: unknown) =>
      fromValue(makeResult({ echo: stringify(variables) })),
    );
    const client = { executeQuery, maybeExtension: () => {} } as unknown as Client;
    const [id, setId] = createSignal('a');
    const { result, dispose } = renderPrimitive(
      () => createQuery(mockQuery as MockQueryWithVars, () => ({ id: id() })),
      client,
    );

    expect(result.current.data).toEqual({ echo: stringify({ id: 'a' }) });

    setId('b');
    flush();

    expect(result.current.data).toEqual({ echo: stringify({ id: 'b' }) });
    expect(isPending(() => result.current.data)).toBe(false);
    dispose();
  });

  it('keeps data while skipped with unchanged variables, resets when variables changed under skip', async () => {
    const { client, subjects } = createMockClient();
    const [id, setId] = createSignal('a');
    const [skip, setSkip] = createSignal(false);
    const { result, dispose } = renderPrimitive(
      () =>
        createQuery(
          mockQuery as MockQueryWithVars,
          () => ({ id: id() }),
          () => ({ skip: skip() }),
        ),
      client,
    );

    subjects.query.next(makeResult({ id: 'a' }));
    await tick();
    expect(result.current.data).toEqual({ id: 'a' });

    setSkip(true);
    flush();
    expect(result.current.data).toEqual({ id: 'a' });

    setId('b');
    flush();

    expect(result.current.data).toBeUndefined();
    expect(isPending(() => result.current.data)).toBe(false);
    dispose();
  });

  it('attributes fresh initialData to the new key on variable change', () => {
    const { client } = createMockClient();
    const [id, setId] = createSignal('a');
    const [seed, setSeed] = createSignal({ id: 'a', name: 'first' });
    const { result, dispose } = renderPrimitive(
      () =>
        createQuery(
          mockQuery as MockNamedQuery,
          () => ({ id: id() }),
          () => ({ initialData: seed() }),
        ),
      client,
    );

    expect(result.current.data).toEqual({ id: 'a', name: 'first' });

    setSeed({ id: 'b', name: 'second' });
    setId('b');
    flush();

    expect(result.current.data).toEqual({ id: 'b', name: 'second' });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('attributes fresh initialData to the new key while skipped', () => {
    const { client } = createMockClient();
    const [id, setId] = createSignal('a');
    const [seed, setSeed] = createSignal({ id: 'a', name: 'first' });
    const { result, dispose } = renderPrimitive(
      () =>
        createQuery(
          mockQuery as MockNamedQuery,
          () => ({ id: id() }),
          () => ({ initialData: seed(), skip: true }),
        ),
      client,
    );

    expect(result.current.data).toEqual({ id: 'a', name: 'first' });

    setSeed({ id: 'b', name: 'second' });
    setId('b');
    flush();

    expect(result.current.data).toEqual({ id: 'b', name: 'second' });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).not.toHaveBeenCalled();
    dispose();
  });

  it('warns when the same initialData reference is reused across keys', () => {
    const report = console.warn;
    const warnings: string[] = [];
    // Only the warning under test is kept from the check for Solid's diagnostics.
    const warn = vi.spyOn(console, 'warn').mockImplementation((message: unknown, ...rest: unknown[]) => {
      if (typeof message === 'string' && message.startsWith('[mearie]')) warnings.push(message);
      else report(message, ...rest);
    });
    const { client } = createMockClient();
    const shared = { id: 'a', name: 'first' };
    const [id, setId] = createSignal('a');
    const { dispose } = renderPrimitive(
      () =>
        createQuery(
          mockQuery as MockNamedQuery,
          () => ({ id: id() }),
          () => ({ initialData: shared }),
        ),
      client,
    );
    flush();
    expect(warnings).toEqual([]);

    setId('b');
    flush();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('initialData');
    warn.mockRestore();
    dispose();
  });

  it('shows the result over initialData, and keeps initialData when the request fails', async () => {
    const server = createServer();
    const page = openUser(server.client, () => ({ initialData: createUser(0) }));
    expect(page.root.textContent).toBe('Name of 1 likes: 0');

    await server.fail();
    expect(page.root.textContent).toBe('Name of 1 likes: 0');

    const refetched = page.query.refetch();
    await server.respond();
    await refetched;
    expect(page.root.textContent).toBe('Name of 1 likes: 1');
  });

  it('does not write into initialData that comes from a store', async () => {
    const server = createServer();
    const [store, setStore] = createStore({ initialData: createUser(0) });
    const { root } = openUser(server.client, () => ({ initialData: store.initialData }));
    expect(root.textContent).toBe('Name of 1 likes: 0');

    await server.respond();
    expect(root.textContent).toBe('Name of 1 likes: 1');
    expect(store.initialData.user?.likes).toBe(0);

    setStore((draft) => {
      draft.initialData.user!.likes = 5;
    });
    flush();
    expect(root.textContent).toBe('Name of 1 likes: 1');
    expect(server.requests).toHaveLength(1);
  });

  it('does not share identity between items of different types with the same id', async () => {
    const server = createServer();
    const [id, setId] = createSignal('1');
    const { query } = openPage(
      server.client,
      () => createQuery(GetCredits, () => ({ id: id() })),
      (data) => data.credits.map((credit) => credit.name).join(', '),
    );
    await server.respond({ credits: [{ __typename: 'Cast', id: '1', name: 'Actor' }] });
    const cast = query.data.credits[0];

    setId('2');
    await tick();
    await server.respond({
      credits: [
        { __typename: 'Crew', id: '1', name: 'Director' },
        { __typename: 'Cast', id: '1', name: 'Actor' },
      ],
    });

    expect(query.data.credits.map(({ name }) => name)).toEqual(['Director', 'Actor']);
    expect(query.data.credits[0]).not.toBe(cast);
    expect(query.data.credits[1]).toBe(cast);
    expect(cast).toEqual({ __typename: 'Cast', id: '1', name: 'Actor' });
  });
});

describe('createQuery skip', () => {
  it('applies skip immediately and does not hold other updates', async () => {
    const server = createServer();
    const [id, setId] = createSignal('1');
    const [skip, setSkip] = createSignal(false);
    const [other, setOther] = createSignal('before');
    const { root } = openPage(
      server.client,
      () =>
        createQuery(
          GetUser,
          () => ({ id: id() }),
          () => ({ skip: skip() }),
        ),
      (data) => `${id()} ${skip()} ${other()} ${showUser(data)}`,
    );
    await server.respond();
    expect(root.textContent).toBe('1 false before Name of 1 likes: 1');

    setSkip(true);
    setId('2');
    setOther('after');
    flush();

    expect(root.textContent).toBe('2 true after skipped');
    expect(server.requests).toHaveLength(1);
  });

  it('applies skip immediately while a request is out', async () => {
    const server = createServer();
    const [id, setId] = createSignal('1');
    const [skip, setSkip] = createSignal(false);
    const { root } = openUser(server.client, () => ({ skip: skip() }), id);
    await server.respond();

    setId('2');
    await tick();
    expect(root.textContent).toBe('Name of 1 likes: 1');

    setSkip(true);
    await tick();
    expect(root.textContent).toBe('skipped');
  });

  it('commits a skip release together with the first result', async () => {
    const server = createServer();
    const [skip, setSkip] = createSignal(true);
    const { root } = openPage(
      server.client,
      () =>
        createQuery(
          GetUser,
          () => ({ id: '1' }),
          () => ({ skip: skip() }),
        ),
      (data) => `${skip()} ${showUser(data)}`,
    );
    expect(root.textContent).toBe('true skipped');

    setSkip(false);
    await tick();
    expect(root.textContent).toBe('true skipped');

    await server.respond();
    expect(root.textContent).toBe('false Name of 1 likes: 1');
  });

  it('leaves the error boundary when a failed query is skipped', async () => {
    const server = createServer();
    const [skip, setSkip] = createSignal(false);
    const { root } = openUser(server.client, () => ({ skip: skip() }));
    await server.fail();
    expect(root.textContent).toBe('failed');

    setSkip(true);
    await tick();
    expect(root.textContent).toBe('skipped');
  });
});

describe('createQuery errors', () => {
  it('keeps the screen when a request fails with data present, and recovers on the next result', async () => {
    const server = createServer();
    await server.query(GetUser, { id: '1' });
    const { root } = openUser(server.client, () => ({ fetchPolicy: 'cache-and-network' }));
    expect(root.textContent).toBe('Name of 1 likes: 1');

    await server.fail();
    expect(root.textContent).toBe('Name of 1 likes: 1');

    await server.like('1');
    expect(root.textContent).toBe('Name of 1 likes: 2');
  });

  it('sends a @required violation to the error boundary even with data present', async () => {
    const server = createServer();
    const page = openPage(
      server.client,
      () => createQuery(GetRequiredUser, () => ({ id: '1' })),
      (data) => data.user?.name,
    );
    await server.respond({ user: { __typename: 'User', id: '1', name: 'Alice' } });
    expect(page.root.textContent).toBe('Alice');

    const user = { ...createUser(1).user, name: null, balance: 100 };
    await server.query(GetUser, { id: '1' }, { user } as unknown as DataOf<typeof GetUser>);

    expect(page.root.textContent).toBe('failed');
    expect((page.error as AggregatedError).errors.map((error) => isExchangeError(error, 'required'))).toEqual([true]);

    await server.query(GetUser, { id: '1' });
    expect(page.root.textContent).toBe('Name of 1');
  });

  it.each([
    ['fetchPolicy', { fetchPolicy: 'cache-only' }],
    ['metadata', { metadata: { cache: { fetchPolicy: 'cache-only' } } }],
  ] as const)('sends a cache-only miss to the error boundary: %s', async (_name, options) => {
    const server = createServer();
    const page = openUser(server.client, () => options);
    await tick();

    expect(page.root.textContent).toBe('failed');
    expect(page.error).toBeInstanceOf(AggregatedError);
    const [error] = (page.error as AggregatedError).errors;
    expect(error?.message).toBe('Query data not found in cache');
    expect(isExchangeError(error, 'cache')).toBe(true);
    expect(server.requests).toEqual([]);
  });

  it('keeps initialData on a cache-only miss', async () => {
    const server = createServer();
    const { root } = openUser(server.client, () => ({ fetchPolicy: 'cache-only', initialData: createUser(5) }));
    await tick();

    expect(root.textContent).toBe('Name of 1 likes: 5');
    expect(server.requests).toEqual([]);
  });

  it.each([
    ['<Loading> within <Errored>', false],
    ['<Errored> within <Loading>', true],
  ])('leaves a cache-only miss once all of the data is in the cache: %s', async (_name, isLoadingOutside) => {
    const server = createServer();
    const { root } = openPage(
      server.client,
      () =>
        createQuery(
          GetUser,
          () => ({ id: '1' }),
          () => ({ fetchPolicy: 'cache-only' }),
        ),
      showUser,
      isLoadingOutside,
    );
    await server.query(GetUserLikes, { id: '1' });
    expect(root.textContent).toBe('failed');

    await server.query(GetUser, { id: '1' });
    expect(root.textContent).toBe('Name of 1 likes: 1');

    await server.like('1');
    expect(root.textContent).toBe('Name of 1 likes: 2');
    expect(server.requests).toHaveLength(3);
  });

  it.each([
    ['to the error', undefined, 'failed'],
    ['to initialData', createUser(5), 'Name of 1 likes: 5'],
  ])('goes back when cache-only data came from a mutation that fails: %s', async (_name, initialData, text) => {
    const server = createServer();
    const { root } = openUser(server.client, () => ({ fetchPolicy: 'cache-only', initialData }));
    await tick();
    expect(root.textContent).toBe(text);

    const saved = server.client.mutation(SaveUser, { id: '1' }, {
      metadata: { cache: { optimisticResponse: createUser(50) } },
    } as MutationOptions<typeof SaveUser>);
    await tick();
    expect(root.textContent).toBe('Name of 1 likes: 50');

    await Promise.all([expect(saved).rejects.toThrow(), server.fail()]);
    await tick();
    expect(root.textContent).toBe(text);

    await server.query(GetUser, { id: '1' });
    expect(root.textContent).toBe('Name of 1 likes: 1');
  });

  it('gives null until the data is in the cache when cache-only is the default of the cache', async () => {
    const server = createServer((http) => [cacheExchange({ fetchPolicy: 'cache-only' }), http]);
    const { root } = openPage(
      server.client,
      () => createQuery(GetUser, () => ({ id: '1' })),
      (data) => ((data as unknown) === null ? 'null' : showUser(data)),
    );
    await server.query(GetUserLikes, { id: '1' });
    expect(root.textContent).toBe('null');

    await server.query(GetUser, { id: '1' });
    expect(root.textContent).toBe('Name of 1 likes: 1');
    expect(server.requests).toHaveLength(2);
  });

  it('leaves the error boundary when variables change', async () => {
    const server = createServer();
    const [id, setId] = createSignal('1');
    const { root } = openUser(server.client, undefined, id);
    await server.fail();
    expect(root.textContent).toBe('failed');

    setId('2');
    await tick();
    await server.respond();

    expect(root.textContent).toBe('Name of 2 likes: 1');
  });

  describe.each([
    ['cacheExchange, <Loading> within <Errored>', withCache, false],
    ['cacheExchange, <Errored> within <Loading>', withCache, true],
    ['no cacheExchange, <Loading> within <Errored>', withoutCache, false],
    ['no cacheExchange, <Errored> within <Loading>', withoutCache, true],
    ['dedupExchange, <Loading> within <Errored>', withDedup, false],
    ['dedupExchange, <Errored> within <Loading>', withDedup, true],
  ])('while the variables load again and turn out the same: %s', (_name, exchanges, isLoadingOutside) => {
    const alice = { user: { __typename: 'User', id: '1', name: 'Alice' } };

    /** Opens a query whose variables load until the test answers with an id. */
    const openWithLoadingId = () => {
      const server = createServer(exchanges);
      const [version, setVersion] = createSignal(1);
      let answer = Promise.withResolvers<string>();
      const id = createRoot((dispose) => {
        cleanups.push(dispose);
        return createMemo(() => {
          version();
          return answer.promise;
        });
      });
      const page = openPage(
        server.client,
        () => createQuery(GetRequiredUser, () => ({ id: id() })),
        (data) => String(data.user?.name),
        isLoadingOutside,
      );

      return {
        server,
        page,
        answerId: async (value: string) => {
          answer.resolve(value);
          await tick();
        },
        loadIdAgain: async () => {
          answer = Promise.withResolvers();
          setVersion((previous) => previous + 1);
          await tick();
        },
      };
    };

    it.each(['a failed first load', 'a @required violation'])('keeps the error of %s', async (kind) => {
      const { server, page, answerId, loadIdAgain } = openWithLoadingId();
      await answerId('1');
      if (kind === 'a failed first load') {
        await server.fail();
      } else {
        await server.respond(alice);
        expect(page.root.textContent).toBe('Alice');
        const refetched = page.query.refetch();
        await server.respond({ user: { ...alice.user, name: null } });
        await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
        // With `dedupExchange`, the cache gives its answer a turn of the event loop later.
        await tick();
      }
      expect(page.root.textContent).toBe('failed');
      const { error } = page;
      const requests = [...server.requests];

      // Once more, as the first time may leave something behind.
      for (let i = 0; i < 2; i += 1) {
        await loadIdAgain();
        expect(page.root.textContent).toBe('failed');
        await answerId('1');
        await tick();
        expect(page.root.textContent).toBe('failed');
        expect(page.error).toBe(error);
        // A component that reads the data from now on gets the same.
        expect(() => page.query.data).toThrow('1 error(s) occurred');
      }
      expect(server.requests).toEqual(requests);

      page.reset();
      await tick();
      expect(page.root.textContent).toBe('failed');
      expect(server.requests).toEqual(requests);

      const refetched = page.query.refetch();
      await server.respond(alice);
      await refetched;
      expect(page.root.textContent).toBe('Alice');
      expect(page.query.data.user?.name).toBe('Alice');
    });

    it('leaves the error behind when they turn out different', async () => {
      const { server, page, answerId, loadIdAgain } = openWithLoadingId();
      await answerId('1');
      await server.fail();

      await loadIdAgain();
      await answerId('2');
      await server.respond({ user: { ...alice.user, id: '2', name: 'Bob' } });

      expect(page.root.textContent).toBe('Bob');
    });

    it.each(['a failed request', 'a @required violation'])(
      'keeps the error of %s that is there on the first render, with variables from another query',
      async (kind) => {
        let answer: Omit<OperationResult, 'operation'> =
          kind === 'a failed request'
            ? { errors: [new GraphQLError('Bad gateway')] }
            : { data: { user: { ...alice.user, name: null } } };
        let gate: Promise<void> | undefined;
        const { client, requests } = createTestClient({
          exchanges,
          resolve: (operation) => {
            if (operation.artifact.name === 'GetRequiredUser') return { operation, ...answer };
            const result = { operation, data: { user: { __typename: 'User', id: '1', likes: 1 } } };
            return gate ? gate.then(() => result) : result;
          },
        });
        const [other, setOther] = createSignal('a');
        const page = openPage(
          client,
          () => {
            const parent = createQuery(GetUserLikes, () => ({ id: other() }));
            return createQuery(GetRequiredUser, () => ({ id: parent.data.user!.id }));
          },
          // With `?.`, as a view that fails on its own would hide that the error is lost.
          (data) => (data as typeof data | undefined)?.user?.name,
          isLoadingOutside,
        );
        // Only `dedupExchange` holds the answers back.
        if (exchanges === withDedup) for (let i = 0; i < 4; i += 1) await tick();
        expect(page.root.textContent).toBe('failed');

        // First in an action, as a load outside of one would hide that the error is lost while the action is open.
        const { promise, resolve } = Promise.withResolvers<void>();
        gate = promise;
        const end = Promise.withResolvers<void>();
        const save = action(function* () {
          setOther('d');
          yield end.promise;
        });
        const saved = save();
        for (let i = 0; i < 2; i += 1) await tick();
        resolve();
        for (let i = 0; i < 2; i += 1) await tick();
        expect(page.root.textContent).toBe('failed');
        end.resolve();
        await saved;
        await tick();
        expect(page.root.textContent).toBe('failed');

        for (const id of ['b', 'c']) {
          const { promise, resolve } = Promise.withResolvers<void>();
          gate = promise;
          setOther(id);
          for (let i = 0; i < 2; i += 1) await tick();
          expect(page.root.textContent).toBe('failed');

          resolve();
          for (let i = 0; i < 2; i += 1) await tick();
          expect(page.root.textContent).toBe('failed');
        }
        expect(page.error).toBeInstanceOf(AggregatedError);
        expect(requests.filter((request) => request.startsWith('GetRequiredUser'))).toHaveLength(1);

        page.reset();
        await tick();
        expect(page.root.textContent).toBe('failed');

        answer = { data: alice };
        await page.query.refetch();
        await tick();
        expect(page.root.textContent).toBe('Alice');
      },
    );
  });
});

describe('createQuery with a condition directly in <Errored>', () => {
  type UserQuery = Query<typeof GetUser>;

  /** Shows a query whose first load has failed. */
  const openFailed = async (hasLoading: boolean) => {
    const server = createServer();
    const [id, setId] = createSignal('1');
    const root = document.createElement('div');
    let query!: UserQuery;
    let reset!: () => void;

    const Boundary = (props: { children: JSX.Element }) => (
      <Errored
        fallback={(_error, resetError) => {
          reset = resetError;
          return <p>failed</p>;
        }}
      >
        {hasLoading ? <Loading fallback={<p>loading</p>}>{props.children}</Loading> : props.children}
      </Errored>
    );
    const View = () => {
      query = createQuery(GetUser, () => ({ id: id() }));
      // Not within an element, which would read the data in another way.
      return <Boundary>{query.data.user ? <p>{query.data.user.name}</p> : <p>nobody</p>}</Boundary>;
    };
    cleanups.push(
      render(
        () => (
          <ClientProvider client={server.client}>
            <Loading fallback={<p>page</p>}>
              <View />
            </Loading>
          </ClientProvider>
        ),
        root,
      ),
    );
    flush();
    expect(root.textContent).toBe(hasLoading ? 'loading' : 'page');
    await server.fail();
    expect(root.textContent).toBe('failed');

    return { server, root, setId, query, reset: () => reset() };
  };

  describe.each([false, true])('within <Loading>: %s', (hasLoading) => {
    it('leaves the error with a refetch', async () => {
      const { server, root, query } = await openFailed(hasLoading);

      const refetched = query.refetch();
      await server.respond();
      await refetched;
      expect(root.textContent).toBe('Name of 1');
    });

    it('leaves the error with new variables', async () => {
      const { server, root, setId } = await openFailed(hasLoading);

      setId('2');
      await tick();
      await server.respond();
      expect(root.textContent).toBe('Name of 2');
    });

    it('leaves the error with a refetch after a reset', async () => {
      const { server, root, query, reset } = await openFailed(hasLoading);

      reset();
      await tick();
      expect(root.textContent).toBe('failed');

      const refetched = query.refetch();
      await server.respond();
      await refetched;
      expect(root.textContent).toBe('Name of 1');
    });
  });
});

describe('createQuery re-execution dependencies', () => {
  it('does not re-execute when a reactive value read inside the options thunk changes', () => {
    const { client } = createMockClient();
    const [unrelated, setUnrelated] = createSignal(0);
    const { dispose } = renderPrimitive(
      () =>
        createQuery(mockQuery, undefined, () => {
          void unrelated();
          return { fetchPolicy: 'cache-first' };
        }),
      client,
    );

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).toHaveBeenCalledTimes(1);

    setUnrelated(1);
    flush();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('does not re-execute when a reactive value that the client reads changes', async () => {
    const [token, setToken] = createSignal('old');
    const tokens: string[] = [];
    const { client } = createTestClient({
      exchanges: withoutCache,
      resolve: (operation) => {
        tokens.push(token());
        return answerUser(operation);
      },
    });
    const { root } = openUser(client);
    await tick();
    expect(root.textContent).toBe('Name of 1 likes: 7');

    setToken('new');
    await tick();
    expect(tokens).toEqual(['old']);
  });

  it('does not re-execute when the variables are a new object with the same content', () => {
    const { client } = createMockClient();
    const [variables, setVariables] = createSignal({ id: 'a' });
    const { dispose } = renderPrimitive(() => createQuery(mockQuery as MockQueryWithVars, variables), client);

    setVariables({ id: 'a' });
    flush();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('re-executes when the fetchPolicy value changes', () => {
    const { client } = createMockClient();
    const [fetchPolicy, setFetchPolicy] = createSignal<FetchPolicy>('cache-first');
    const { dispose } = renderPrimitive(
      () => createQuery(mockQuery, undefined, () => ({ fetchPolicy: fetchPolicy() })),
      client,
    );

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).toHaveBeenCalledTimes(1);

    setFetchPolicy('network-only');
    flush();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeQuery).toHaveBeenLastCalledWith(mockQuery, undefined, { fetchPolicy: 'network-only' });
    dispose();
  });
});

// Solid keeps the previous state of a store for a plain read while the data for the next one is loading. An exchange that
// reads the variables late would get the previous ones.
describe('createQuery with variables that hold a store', () => {
  type Server = ReturnType<typeof createServer>;
  type SearchVariables = VariablesOf<typeof SearchCredits>;
  type Search = { variables: () => SearchVariables; change: (word: string) => void | Promise<void> };

  const createForm = (toVariables: (form: { filter: { word: string } }) => SearchVariables) => (): Search => {
    const [form, setForm] = createStore({ filter: { word: 'a' } });
    return {
      variables: () => toVariables(form),
      change: (word) => {
        setForm((draft) => {
          draft.filter.word = word;
        });
      },
    };
  };

  /** Searches for what another query has loaded. */
  const createList = (server: Server): Search => {
    const [id, setId] = createSignal('a');
    const list = createQuery(GetCredits, () => ({ id: id() }));
    return {
      variables: () => ({ filter: list.data.credits }),
      change: async (word) => {
        setId(word);
        await server.respond({ credits: [{ __typename: 'Cast', id: word, name: word }] });
      },
    };
  };

  const openSearch = (server: Server, createSearch: (server: Server) => Search) => {
    let search!: Search;
    const page = openPage(
      server.client,
      () => {
        search = createSearch(server);
        return createQuery(SearchCredits, search.variables);
      },
      (data) => `${stringify(search.variables())} | ${data.credits.map(({ name }) => name).join(', ')}`,
    );

    return {
      ...page,
      search,
      /** Answers with the variables that an exchange reads only now. */
      respond: async () => {
        const { operation, answer } = await server.next();
        const asked = stringify(operation.variables);
        const credits = [{ __typename: 'Cast', id: `result for ${asked}`, name: `result for ${asked}` }];
        answer.resolve({ operation, data: { credits } });
        await tick();
      },
      requests: () => server.requests.filter((request) => request.startsWith('SearchCredits:')),
    };
  };

  it.each([
    ['a store', createForm((form) => form), withDedup, (word: string) => ({ filter: { word } })],
    [
      'a store in an object',
      createForm((form) => ({ filter: { by: form.filter } })),
      withDedup,
      (word: string) => ({ filter: { by: { word } } }),
    ],
    [
      'a store in a list',
      createForm((form) => ({ filter: [form.filter] })),
      withDedup,
      (word: string) => ({ filter: [{ word }] }),
    ],
    [
      'a list from the data of another query',
      createList,
      withDedup,
      (word: string) => ({ filter: [{ __typename: 'Cast', id: word, name: word }] }),
    ],
    [
      'a store, without dedup',
      createForm((form) => ({ filter: { by: form.filter } })),
      withCache,
      (word: string) => ({ filter: { by: { word } } }),
    ],
    [
      'a store, without a cache',
      createForm((form) => ({ filter: { by: form.filter } })),
      withoutCache,
      (word: string) => ({ filter: { by: { word } } }),
    ],
  ])('shows the result for what the page shows: %s', async (_name, createSearch, exchanges, toVariables) => {
    const server = createServer(exchanges);
    const { root, query, search, respond, requests } = openSearch(server, createSearch);
    const expected: string[] = [];
    const answer = async (word: string) => {
      await respond();
      const asked = stringify(toVariables(word));
      expected.push(`SearchCredits:${asked}`);
      expect(root.textContent).toBe(`${asked} | result for ${asked}`);
    };

    if (createSearch === createList) await search.change('a');
    await answer('a');

    for (const word of ['b', 'c']) {
      await search.change(word);
      await answer(word);
    }

    const refetched = query.refetch();
    await answer('c');
    await refetched;

    expect(requests()).toEqual(expected);
  });

  it('sends the metadata that belongs to the variables', async () => {
    const server = createServer(withoutCache);
    const [store, setStore] = createStore({ id: 'a', metadata: { auth: { token: 'token of a' } } });
    const { root, query } = openUser(
      server.client,
      () => ({ metadata: store.metadata }),
      () => store.id,
    );
    const change = (id: string) => {
      setStore((draft) => {
        draft.id = id;
        draft.metadata.auth.token = `token of ${id}`;
      });
    };
    const sent: string[] = [];
    const respond = async () => {
      const { operation, answer } = await server.next();
      const { auth } = operation.metadata as { auth?: { token: string } };
      sent.push(`${stringify(operation.variables)} ${auth?.token}`);
      answer.resolve(answerUser(operation));
      await tick();
    };
    await respond();

    change('b');
    await respond();
    change('c');
    await tick();
    const refetched = query.refetch();
    await tick();
    await respond();
    await respond();
    await refetched;

    expect(root.textContent).toBe('Name of c likes: 7');
    expect(sent).toEqual(['a', 'b', 'c', 'c'].map((id) => `{"id":"${id}"} token of ${id}`));
  });

  it('does not ask again for variables that turn out the same', async () => {
    const server = createServer();
    const [form, setForm] = createStore({ filter: { words: ['a'], page: 1 }, note: 'old' });
    const runs = vi.fn(() => ({ filter: form.filter }));
    const { respond, requests } = openSearch(server, () => ({ variables: runs, change: () => {} }));
    await respond();
    runs.mockClear();

    setForm((draft) => {
      draft.note = 'new';
    });
    flush();
    expect(runs).not.toHaveBeenCalled();

    setForm((draft) => {
      draft.filter = { words: ['a'], page: 1 };
    });
    await tick();
    expect(requests()).toHaveLength(1);
  });

  it('passes class instances on as they are', () => {
    const { client } = createMockClient();
    const file = new File(['text'], 'file.txt');
    const date = new Date(0);
    const money = new Money(1);
    const [form] = createStore({ date });
    const { dispose } = renderPrimitive(
      () => createQuery(SearchCredits, () => ({ filter: { form, list: [money], file } })),
      client,
    );

    const { filter } = (client.executeQuery as unknown as Mock).mock.calls[0]![1] as {
      filter: { form: typeof form; list: Money[]; file: File };
    };
    expect(filter.form.date).toBe(date);
    expect(filter.file).toBe(file);
    expect(filter.list[0]).toBe(money);
    dispose();
  });
});

describe('createQuery modal reopen regression', () => {
  it('never shows the previous key data when reactivated with a different warmed key', () => {
    const { client } = createSyncClient({
      [stringify({ ids: ['a'] })]: makeResult({ items: [{ id: 'a', secret: 'alpha' }] }),
      [stringify({ ids: ['b'] })]: makeResult({ items: [{ id: 'b', secret: null }] }),
    });

    const [ids, setIds] = createSignal<string[]>(['a']);
    const seen: string[] = [];
    const { result, dispose } = renderPrimitive(() => {
      const query = createQuery(
        mockQuery as MockQueryWithIds,
        () => ({ ids: ids() }),
        () => ({ skip: ids().length === 0 }),
      );

      createEffect(
        () => JSON.stringify(query.data ?? null),
        (snapshot) => void seen.push(snapshot),
      );

      return query;
    }, client);
    flush();

    expect(result.current.data).toEqual({ items: [{ id: 'a', secret: 'alpha' }] });

    // close: skip + variables reset in one change
    setIds([]);
    flush();
    expect(result.current.data).toBeUndefined();

    // reopen with a different key
    const before = seen.length;
    setIds(['b']);
    flush();

    expect(result.current.data).toEqual({ items: [{ id: 'b', secret: null }] });
    expect(seen.slice(before)).toEqual([JSON.stringify({ items: [{ id: 'b', secret: null }] })]);
    dispose();
  });
});

describe('createQuery fine-grained reactivity', () => {
  it('preserves data reference identity through a patch', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createQuery(mockQuery), client);

    subjects.query.next(makeResult({ id: 'a', name: 'first' }));
    await tick();

    const before = result.current.data;
    expect(before).toEqual({ id: 'a', name: 'first' });

    subjects.query.next(
      makeResult(undefined, {
        metadata: { cache: { patches: [{ type: 'set', path: ['name'], value: 'second' }] } },
      }),
    );
    await tick();

    expect(result.current.data).toBe(before);
    expect(result.current.data).toEqual({ id: 'a', name: 'second' });
    dispose();
  });

  it('hands out class scalars as they are, so that their private fields work', async () => {
    class Price {
      readonly #amount: number;

      constructor(amount: number) {
        this.#amount = amount;
      }

      format(): string {
        return `$${this.#amount}`;
      }
    }
    type Data = { items: { price: Price }[] };

    const { client, subjects } = createMockClient();
    const { root, query } = openPage(
      client,
      () => createQuery(mockQuery),
      (data) => (data as Data).items.map(({ price }) => price.format()).join(', '),
    );
    const prices = [new Price(1), new Price(2)];

    subjects.query.next(makeResult({ items: prices.map((price, id) => ({ id, price })) }));
    await tick();
    expect(root.textContent).toBe('$1, $2');
    expect((query.data as Data).items.map(({ price }) => price)).toEqual(prices);
    expect((query.data as Data).items[0]!.price).toBe(prices[0]);

    const patched = new Price(3);
    subjects.query.next(
      makeResult(undefined, {
        metadata: { cache: { patches: [{ type: 'set', path: ['items', 0, 'price'], value: patched }] } },
      }),
    );
    await tick();
    expect(root.textContent).toBe('$3, $2');
    expect((query.data as Data).items[0]!.price).toBe(patched);
  });

  it('serves the new root when a root-level set patch replaces the payload', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createQuery(mockQuery), client);

    subjects.query.next(makeResult({ id: 'a', name: 'first' }));
    await tick();
    expect(result.current.data).toEqual({ id: 'a', name: 'first' });

    subjects.query.next(
      makeResult(undefined, {
        metadata: { cache: { patches: [{ type: 'set', path: [], value: { id: 'b', name: 'second' } }] } },
      }),
    );
    await tick();

    expect(result.current.data).toEqual({ id: 'b', name: 'second' });

    subjects.query.next(
      makeResult(undefined, {
        metadata: { cache: { patches: [{ type: 'set', path: ['name'], value: 'third' }] } },
      }),
    );
    await tick();

    expect(result.current.data).toEqual({ id: 'b', name: 'third' });
    dispose();
  });

  it('re-runs only the effects that read the changed field, and no data reader on refetch', async () => {
    const { client, subjects } = createMockClient();
    let nameRuns = 0;
    let otherRuns = 0;
    let seenName: unknown;

    const { result, dispose } = renderPrimitive(() => {
      const query = createQuery(mockQuery);

      createEffect(
        () => {
          nameRuns += 1;
          return (query.data as { name?: string }).name;
        },
        (name) => {
          seenName = name;
        },
      );

      createEffect(
        () => {
          otherRuns += 1;
          return (query.data as { other?: string }).other;
        },
        () => {},
      );

      return query;
    }, client);

    subjects.query.next(makeResult({ id: 'a', name: 'first', other: 'x' }));
    await tick();

    expect(result.current.data).toEqual({ id: 'a', name: 'first', other: 'x' });
    const baseNameRuns = nameRuns;
    const baseOtherRuns = otherRuns;

    subjects.query.next(
      makeResult(undefined, {
        metadata: { cache: { patches: [{ type: 'set', path: ['other'], value: 'y' }] } },
      }),
    );
    await tick();

    expect(otherRuns).toBe(baseOtherRuns + 1);
    expect(nameRuns).toBe(baseNameRuns);

    subjects.query.next(
      makeResult(undefined, {
        metadata: { cache: { patches: [{ type: 'set', path: ['name'], value: 'second' }] } },
      }),
    );
    await tick();

    expect(nameRuns).toBe(baseNameRuns + 1);
    expect(seenName).toBe('second');
    expect(otherRuns).toBe(baseOtherRuns + 1);
    expect(result.current.data).toEqual({ id: 'a', name: 'second', other: 'y' });

    const refetched = result.current.refetch();
    await tick();

    expect(nameRuns).toBe(baseNameRuns + 1);
    expect(otherRuns).toBe(baseOtherRuns + 1);

    subjects.query.next(makeResult({ id: 'a', name: 'second', other: 'y' }));
    await refetched;
    await tick();

    expect(nameRuns).toBe(baseNameRuns + 1);
    expect(otherRuns).toBe(baseOtherRuns + 1);
    dispose();
  });
});

describe('createQuery with optimistic responses', () => {
  it('shows an optimistic response inside a user action, then the server value', async () => {
    const server = createServer();
    const { root } = openUser(server.client);
    await server.respond();

    const like = action(function* () {
      yield server.client.mutation(
        LikeUser,
        { id: '1' },
        { metadata: { cache: { optimisticResponse: { likeUser: { __typename: 'User', id: '1', likes: 50 } } } } },
      );
    });
    const liked = like();
    await tick();
    expect(root.textContent).toBe('Name of 1 likes: 50');

    server.user.likes = 2;
    await server.respond();
    await liked;
    await tick();
    expect(root.textContent).toBe('Name of 1 likes: 2');
  });

  // Not in an effect, as Solid runs effects once every query has the new data.
  it('shows the latest data when a listener to another query changes the cache', async () => {
    const server = createServer();
    await server.query(GetUser, { id: '1' });
    let isReset = false;
    cleanups.push(
      pipe(
        server.client.executeQuery(GetUserLikes, { id: '1' }),
        subscribe({
          next: ({ metadata }) => {
            if (isReset || !metadata?.cache?.patches) return;
            isReset = true;
            const optimisticResponse = { likeUser: { __typename: 'User' as const, id: '1', likes: 0 } };
            server.client
              .mutation(LikeUser, { id: '1' }, { metadata: { cache: { optimisticResponse } } })
              .catch(() => {});
          },
        }),
      ),
    );
    const { root } = openUser(server.client);
    await tick();
    expect(root.textContent).toBe('Name of 1 likes: 1');

    server.user.likes = 5;
    await server.query(GetUser, { id: '1' });

    expect(isReset).toBe(true);
    expect(root.textContent).toBe('Name of 1 likes: 0');
  });
});

const policies = {
  'cache-first': { fetchPolicy: 'cache-first' },
  'cache-and-network': { fetchPolicy: 'cache-and-network' },
  'network-only': { fetchPolicy: 'network-only' },
  'cache-only': { fetchPolicy: 'cache-only' },
  'no cacheExchange': { exchanges: withoutCache },
  'cacheExchange({ fetchPolicy: network-only })': {
    exchanges: (http) => [cacheExchange({ fetchPolicy: 'network-only' }), http],
  },
  'dedupExchange in front of the cache': { exchanges: withDedup },
} satisfies Record<string, { fetchPolicy?: FetchPolicy; exchanges?: (http: Exchange) => Exchange[] }>;

type PolicyName = keyof typeof policies;

const policyNames = Object.keys(policies) as PolicyName[];

/** Opens the user with one like, and forgets the requests this took. */
const openLoadedUser = async (name: PolicyName, id?: Accessor<string>) => {
  const { fetchPolicy, exchanges }: { fetchPolicy?: FetchPolicy; exchanges?: (http: Exchange) => Exchange[] } =
    policies[name];
  const server = createServer(exchanges);
  if (fetchPolicy === 'cache-only') await server.query(GetUser, { id: '1' });

  const page = openUser(server.client, () => ({ fetchPolicy }), id);
  await tick();
  if (server.waiting.length > 0) await server.respond();
  expect(page.root.textContent).toBe('Name of 1 likes: 1');
  server.requests.length = 0;

  return { server, page };
};

/** Tells what became of a promise once everything that is queued has run. */
const settledState = async (promise: Promise<unknown>): Promise<string> => {
  let state = 'waiting';
  promise.then(
    () => {
      state = 'resolved';
    },
    () => {
      state = 'rejected';
    },
  );
  await tick();
  return state;
};

describe.each(policyNames)('refetch: %s', (name) => {
  it('sends one request and resolves once data is readable', async () => {
    const { server, page } = await openLoadedUser(name);

    server.user.likes = 9;
    const read = page.query.refetch().then(() => page.query.data?.user?.likes);
    server.waiting.unshift(await server.next());
    expect(server.requests).toEqual(['GetUser:{"id":"1"}']);
    expect(page.root.textContent).toBe('Name of 1 likes: 1');

    await server.respond();
    expect(await read).toBe(9);
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
    await tick();
    expect(server.requests).toHaveLength(1);
  });

  it('works inside a user action', async () => {
    const { server, page } = await openLoadedUser(name);
    const [note, setNote] = createSignal('before');

    server.user.likes = 9;
    const reload = action(function* () {
      setNote('after');
      yield page.query.refetch();
    });
    const reloaded = reload();
    await tick();
    expect(note()).toBe('before');

    await server.respond();
    expect(await settledState(reloaded)).toBe('resolved');
    expect(note()).toBe('after');
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
    expect(server.requests).toHaveLength(1);
  });

  it('works inside a user action that changed the query before', async () => {
    const { server, page } = await openLoadedUser(name);

    const like = action(function* () {
      yield server.client.mutation(LikeUser, { id: '1' });
      yield page.query.refetch();
    });
    const liked = like();
    await tick();
    server.user.likes = 2;
    await server.respond();
    await tick();
    server.user.likes = 9;
    await server.respond();

    expect(await settledState(liked)).toBe('resolved');
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
  });

  it('works inside a user action that changed the variables before', async () => {
    const [id, setId] = createSignal('1');
    const { server, page } = await openLoadedUser(name, id);

    const open = action(function* () {
      setId('2');
      yield page.query.refetch();
    });
    const opened = open();
    server.waiting.unshift(await server.next());
    expect(server.requests).toContain('GetUser:{"id":"2"}');
    expect(server.requests).not.toContain('GetUser:{"id":"1"}');
    while (server.waiting.length > 0) await server.respond();

    expect(await settledState(opened)).toBe('resolved');
    await tick();
    expect(page.root.textContent).toBe('Name of 2 likes: 1');
  });

  it('rejects with AggregatedError and keeps the screen', async () => {
    const { server, page } = await openLoadedUser(name);

    const refetched = page.query.refetch();
    await tick();
    await server.fail();

    await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
    expect(page.root.textContent).toBe('Name of 1 likes: 1');
    expect(server.requests).toHaveLength(1);

    server.user.likes = 9;
    const retried = page.query.refetch();
    await tick();
    await server.respond();
    await retried;
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
  });

  it('recovers from a failed first load through refetch', async () => {
    const { fetchPolicy, exchanges }: { fetchPolicy?: FetchPolicy; exchanges?: (http: Exchange) => Exchange[] } =
      policies[name];
    const server = createServer(exchanges);
    const page = openUser(server.client, () => ({ fetchPolicy }));
    await tick();
    if (server.waiting.length > 0) await server.fail();
    expect(page.root.textContent).toBe('failed');

    const failedAgain = page.query.refetch();
    await tick();
    await server.fail();
    await expect(failedAgain).rejects.toBeInstanceOf(AggregatedError);
    expect(page.root.textContent).toBe('failed');

    const refetched = page.query.refetch();
    await tick();
    await server.respond();
    await refetched;
    expect(page.root.textContent).toBe('Name of 1 likes: 1');
  });

  it('settles refetch after unmount without diagnostics', async () => {
    const { server, page } = await openLoadedUser(name);

    const refetched = page.query.refetch();
    server.waiting.push(await server.next());
    page.dispose();

    // It does not wait for the server any longer.
    expect(await settledState(refetched)).toBe('resolved');
    await server.respond();
  });
});

describe('refetch', () => {
  it.each(['cache-first', 'cache-and-network', 'cache-only', 'dedupExchange in front of the cache'] as const)(
    'keeps receiving cache updates after refetch: %s',
    async (name) => {
      const { server, page } = await openLoadedUser(name);

      const refetched = page.query.refetch();
      await tick();
      await server.respond();
      await refetched;
      await server.like('1');

      expect(page.root.textContent).toBe('Name of 1 likes: 2');
    },
  );

  it.each(['cache-first', 'cache-and-network', 'cache-only', 'dedupExchange in front of the cache'] as const)(
    'keeps receiving cache updates after a failed refetch: %s',
    async (name) => {
      const { server, page } = await openLoadedUser(name);

      const refetched = page.query.refetch();
      await tick();
      await server.fail();
      await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
      await server.like('1');

      expect(page.root.textContent).toBe('Name of 1 likes: 2');
    },
  );

  it('keeps receiving cache updates after it recovered from a failed first load', async () => {
    const server = createServer();
    const page = openUser(server.client);
    await server.fail();

    const refetched = page.query.refetch();
    await server.respond();
    await refetched;
    await server.like('1');

    expect(page.root.textContent).toBe('Name of 1 likes: 2');
  });

  it('shows cache updates that arrive while it waits', async () => {
    const server = createServer();
    const page = openUser(server.client);
    await server.respond();

    const refetched = page.query.refetch();
    const refetch = await server.next();
    await server.like('1');
    expect(page.root.textContent).toBe('Name of 1 likes: 2');

    server.waiting.push(refetch);
    await server.respond();
    await refetched;
    expect(page.root.textContent).toBe('Name of 1 likes: 2');
  });

  it.each(['reset, then refetch', 'refetch, then reset'])(
    'recovers from a failed first load together with reset: %s',
    async (order) => {
      const server = createServer();
      const page = openUser(server.client);
      await server.fail();
      expect(page.root.textContent).toBe('failed');

      if (order === 'reset, then refetch') page.reset();
      const refetched = page.query.refetch();
      if (order === 'refetch, then reset') page.reset();
      await tick();
      while (server.waiting.length > 0) await server.respond();
      await refetched;

      expect(page.root.textContent).toBe('Name of 1 likes: 1');
    },
  );

  it('does not raise an unhandled rejection when the promise is ignored', async () => {
    const rejections: unknown[] = [];
    const record = (reason: unknown) => void rejections.push(reason);
    process.on('unhandledRejection', record);
    const { server, page } = await openLoadedUser('cache-first');

    void page.query.refetch();
    await server.fail();
    await tick();
    expect(page.root.textContent).toBe('Name of 1 likes: 1');

    // This one still waits for its variables when the component goes away.
    const id = createRoot(() => createMemo(() => new Promise<string>(() => {})));
    const loading = openUser(server.client, undefined, id);
    void loading.query.refetch();
    await tick();
    loading.dispose();
    await tick();
    process.off('unhandledRejection', record);

    expect(rejections).toEqual([]);
  });

  it.each([
    ['cacheExchange', withCache],
    ['no cacheExchange', withoutCache],
  ])('requests and shows the result while skipped: %s', async (_name, exchanges) => {
    const server = createServer(exchanges);
    const [id, setId] = createSignal('1');
    const page = openUser(server.client, () => ({ skip: true }), id);
    expect(page.root.textContent).toBe('skipped');

    const refetched = page.query.refetch();
    await server.respond();
    await refetched;
    expect(page.root.textContent).toBe('Name of 1 likes: 1');
    expect(server.requests).toEqual(['GetUser:{"id":"1"}']);

    if (exchanges === withCache) {
      await server.like('1');
      expect(page.root.textContent).toBe('Name of 1 likes: 2');
    }

    setId('2');
    flush();
    expect(page.root.textContent).toBe('skipped');
  });

  it('drops a refetch result when variables changed meanwhile', async () => {
    for (const exchanges of [withCache, withoutCache]) {
      const server = createServer(exchanges);
      const [id, setId] = createSignal('1');
      const page = openUser(server.client, undefined, id);
      await server.respond();

      const refetched = page.query.refetch();
      const refetch = await server.next();
      setId('2');
      const load = await server.next();
      expect(server.requests.slice(1)).toEqual(['GetUser:{"id":"1"}', 'GetUser:{"id":"2"}']);

      server.waiting.push(refetch);
      await server.respond({ user: { ...createUser(99).user, balance: 100 } });
      expect(page.root.textContent).toBe('Name of 1 likes: 1');

      server.waiting.push(load);
      await server.respond();
      expect(page.root.textContent).toBe('Name of 2 likes: 1');
      expect(await settledState(refetched)).toBe('resolved');
      expect(server.requests).toHaveLength(3);
    }
  });

  it('never pairs a refetch result with other variables, whenever they change', async () => {
    for (let delay = 0; delay < 12; delay += 1) {
      const server = createServer(withoutCache);
      const [id, setId] = createSignal('1');
      const page = openPage(
        server.client,
        () => createQuery(GetUser, () => ({ id: id() })),
        (data) => `${id()}:${data.user?.id}`,
      );
      await server.respond();

      const refetched = page.query.refetch();
      const { operation, answer } = await server.next();
      answer.resolve(answerUser(operation));
      for (let i = 0; i < delay; i += 1) await Promise.resolve();
      setId('2');
      await tick();
      expect(page.root.textContent).toBe('1:1');

      await server.respond();
      expect(page.root.textContent).toBe('2:2');
      expect(await settledState(refetched)).toBe('resolved');
    }
  });

  it.each([
    ['cacheExchange', withCache],
    ['no cacheExchange', withoutCache],
    ['dedupExchange', withDedup],
  ])('gives each of two refetches its own answer: %s', async (_name, exchanges) => {
    const server = createServer(exchanges);
    const page = openUser(server.client);
    await server.respond();

    const first = page.query.refetch();
    const second = page.query.refetch();
    server.user.likes = 8;
    await server.respond();
    expect(await settledState(first)).toBe('resolved');
    expect(await settledState(second)).toBe('waiting');
    expect(page.root.textContent).toBe('Name of 1 likes: 8');

    server.user.likes = 9;
    await server.respond();
    expect(await settledState(second)).toBe('resolved');
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
    expect(server.requests).toHaveLength(3);
  });

  it.each([
    ['cacheExchange', withCache],
    ['no cacheExchange', withoutCache],
    ['dedupExchange', withDedup],
  ])('keeps two answers apart that arrive at the same time: %s', async (_name, exchanges) => {
    for (const failing of [0, 1]) {
      const server = createServer(exchanges);
      const page = openUser(server.client);
      await server.respond();

      const refetches = [page.query.refetch(), page.query.refetch()];
      const requests = [await server.next(), await server.next()];
      server.user.likes = 9;
      for (const [index, { operation, answer }] of requests.entries()) {
        if (index === failing) answer.reject(new Error('Offline'));
        else answer.resolve(answerUser(operation, server.user));
      }

      expect(await settledState(refetches[failing]!)).toBe('rejected');
      expect(await settledState(refetches[1 - failing]!)).toBe('resolved');
      expect(page.root.textContent).toBe('Name of 1 likes: 9');
    }
  });

  it.each([
    ['cacheExchange', withCache],
    ['no cacheExchange', withoutCache],
    ['dedupExchange', withDedup],
  ])('leaves a first load that is still out alone when it fails: %s', async (_name, exchanges) => {
    const server = createServer(exchanges);
    const page = openUser(server.client);
    const load = await server.next();

    const refetched = page.query.refetch();
    await server.fail();
    await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
    expect(page.root.textContent).toBe('loading');

    server.waiting.push(load);
    await server.respond();
    expect(page.root.textContent).toBe('Name of 1 likes: 1');
    expect(server.requests).toHaveLength(2);
  });

  it('leaves a first load that is still out alone when it fails with a violation of @required, too', async () => {
    const server = createServer();
    const page = openPage(
      server.client,
      () => createQuery(GetRequiredUser, () => ({ id: '1' })),
      (data) => data.user?.name,
    );
    const load = await server.next();

    const refetched = page.query.refetch();
    const { operation, answer } = await server.next();
    answer.resolve({
      operation,
      data: { user: { __typename: 'User', id: '1', name: null } },
      errors: [new GraphQLError('No name', { path: ['user', 'name'] })],
    });
    await expect(refetched).rejects.toBeInstanceOf(AggregatedError);

    server.waiting.push(load);
    await server.respond({ user: { __typename: 'User', id: '1', name: 'Alice' } });
    expect(page.root.textContent).toBe('Alice');
    expect(server.requests).toHaveLength(2);
  });

  it.each([
    ['cacheExchange', withCache],
    ['dedupExchange', withDedup],
  ])('leaves an update that is still out alone when it fails: %s', async (_name, exchanges) => {
    const server = createServer(exchanges);
    await server.query(GetUser, { id: '1' });
    const page = openUser(server.client, () => ({ fetchPolicy: 'cache-and-network' }));
    const load = await server.next();

    const refetched = page.query.refetch();
    await server.fail();
    await expect(refetched).rejects.toBeInstanceOf(AggregatedError);

    server.user.likes = 9;
    server.waiting.push(load);
    await server.respond();
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
  });

  it.each(['network-only', 'no cacheExchange', 'cache-first', 'dedupExchange in front of the cache'] as const)(
    'settles when the query is skipped meanwhile: %s',
    async (name) => {
      const { fetchPolicy, exchanges }: { fetchPolicy?: FetchPolicy; exchanges?: (http: Exchange) => Exchange[] } =
        policies[name];
      // Before the request, before its answer, and while the answer is on its way.
      for (let delay = -2; delay < 12; delay += 1) {
        const server = createServer(exchanges);
        const [skip, setSkip] = createSignal(false);
        const page = openUser(server.client, () => ({ fetchPolicy, skip: skip() }));
        await server.respond();

        server.user.likes = 9;
        const refetched = page.query.refetch();
        if (delay === -2) setSkip(true);
        const { operation, answer } = await server.next();
        if (delay === -1) {
          setSkip(true);
          await tick();
        }
        answer.resolve(answerUser(operation, server.user));
        for (let i = 0; i < delay; i += 1) await Promise.resolve();
        setSkip(true);
        await tick();

        expect(await settledState(refetched)).toBe('resolved');
        expect(page.root.textContent).toBe('Name of 1 likes: 9');
        page.dispose();
      }
    },
  );

  it.each([
    ['cacheExchange', withCache],
    ['no cacheExchange', withoutCache],
    ['dedupExchange', withDedup],
  ])('keeps the screen when a violation of @required comes with a GraphQL error: %s', async (_name, exchanges) => {
    const server = createServer(exchanges);
    const page = openPage(
      server.client,
      () => createQuery(GetRequiredUser, () => ({ id: '1' })),
      (data) => data.user?.name,
    );
    await server.respond({ user: { __typename: 'User', id: '1', name: 'Alice' } });

    const refetched = page.query.refetch();
    const { operation, answer } = await server.next();
    answer.resolve({
      operation,
      data: { user: { __typename: 'User', id: '1', name: null } },
      errors: [new GraphQLError('No name', { path: ['user', 'name'] })],
    });

    await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
    await tick();
    expect(page.root.textContent).toBe('Alice');
  });

  it('leaves nothing behind when variables change meanwhile', async () => {
    for (const exchanges of [withCache, withoutCache, withDedup]) {
      const server = createServer(exchanges);
      const [id, setId] = createSignal('1');
      const page = openUser(server.client, undefined, id);
      await server.respond();
      const add = vi.spyOn(AbortSignal.prototype, 'addEventListener');
      const remove = vi.spyOn(AbortSignal.prototype, 'removeEventListener');

      const refetched = page.query.refetch();
      const refetch = await server.next();
      setId('2');
      await server.respond();
      server.waiting.push(refetch);
      await server.respond();
      await refetched;

      const removed = new Set(remove.mock.calls.map(([, listener]) => listener));
      expect(add).toHaveBeenCalled();
      expect(add.mock.calls.filter(([, listener]) => !removed.has(listener))).toEqual([]);
      expect(page.root.textContent).toBe('Name of 2 likes: 1');
      add.mockRestore();
      remove.mockRestore();
    }
  });

  it('requests again as usual after it when the fetch policy changes', async () => {
    const server = createServer();
    const [fetchPolicy, setFetchPolicy] = createSignal<FetchPolicy>('cache-first');
    const page = openUser(server.client, () => ({ fetchPolicy: fetchPolicy() }));
    await server.respond();
    const refetched = page.query.refetch();
    await server.respond();
    await refetched;

    setFetchPolicy('cache-and-network');
    server.user.likes = 9;
    await server.respond();
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
  });

  it('does not lose its answer to an older request that pushes a result at the same time', async () => {
    for (let delay = 0; delay < 12; delay += 1) {
      const { client, subjects } = createMockClient();
      const execute = vi.spyOn(client, 'executeQuery');
      const { result, dispose } = renderPrimitive(() => createQuery(mockQuery), client);
      subjects.query.next(makeResult({ id: 'a', name: 'first' }));
      await tick();

      const refetched = result.current.refetch();
      await tick();
      subjects.query.next(makeResult({ id: 'a', name: 'second' }));
      for (let i = 0; i < delay; i += 1) await Promise.resolve();
      subjects.query.next(makeResult({ id: 'a', name: 'third' }));
      await refetched;
      await tick();

      expect(execute).toHaveBeenCalledTimes(2);
      dispose();
    }
  });

  it.each([
    ['cacheExchange', withCache],
    ['no cacheExchange', withoutCache],
  ])('cancels its request when the component is gone: %s', async (_name, exchanges) => {
    const running = new Set<string>();
    const record: Exchange = ({ forward }) => ({
      name: 'record',
      io: (operations) =>
        pipe(
          operations,
          tap(({ variant, key }) => {
            if (variant === 'teardown') running.delete(key);
            else running.add(key);
          }),
          forward,
        ),
    });
    const server = createServer((http) => [record, ...exchanges(http)]);
    const page = openUser(server.client);
    await server.respond();

    const refetched = page.query.refetch();
    await server.next();
    expect(running.size).toBe(2);
    page.dispose();
    await refetched;
    expect(running.size).toBe(0);
  });

  it('applies list updates once after it, behind dedupExchange', async () => {
    const server = createServer(withDedup);
    const [first, second] = ['a', 'b'].map((name) => ({ __typename: 'Cast' as const, id: name, name }));
    const page = openPage(
      server.client,
      () => createQuery(GetCredits, () => ({ id: '1' })),
      (data) => data.credits.map((credit) => credit.name).join(','),
    );
    await server.respond({ credits: [first] });

    const refetched = page.query.refetch();
    await server.respond({ credits: [first] });
    await refetched;
    await server.query(GetCredits, { id: '1' }, { credits: [first!, second!] });

    expect(page.root.textContent).toBe('a,b');
  });

  it('uses the variables that were set right before it', async () => {
    const server = createServer(withoutCache);
    const [id, setId] = createSignal('1');
    const page = openUser(server.client, () => ({ skip: true }), id);

    setId('2');
    const refetched = page.query.refetch();
    await tick();
    expect(server.requests).toEqual(['GetUser:{"id":"2"}']);

    await server.respond();
    await refetched;
    expect(page.root.textContent).toBe('Name of 2 likes: 1');
  });

  it('waits for variables that are still loading', async () => {
    const server = createServer(withoutCache);
    const loaded = Promise.withResolvers<string>();
    const id = createRoot(() => createMemo(() => loaded.promise));
    const page = openUser(server.client, undefined, id);

    const refetched = page.query.refetch();
    await tick();
    expect(server.requests).toEqual([]);

    loaded.resolve('5');
    await tick();
    while (server.waiting.length > 0) await server.respond();
    await refetched;
    expect(page.root.textContent).toBe('Name of 5 likes: 1');
    expect(server.requests).toEqual(['GetUser:{"id":"5"}', 'GetUser:{"id":"5"}']);
  });

  it.each([
    ['cacheExchange', withCache],
    ['no cacheExchange', withoutCache],
    ['dedupExchange', withDedup],
  ])('requests at once while the data of changed variables is loading: %s', async (_name, exchanges) => {
    const server = createServer(exchanges);
    const [id, setId] = createSignal('1');
    const page = openUser(server.client, undefined, id);
    await server.respond();

    setId('2');
    await server.next();
    const refetched = page.query.refetch();
    server.waiting.push(await server.next());
    expect(server.requests.slice(1)).toEqual(['GetUser:{"id":"2"}', 'GetUser:{"id":"2"}']);
    expect(page.root.textContent).toBe('Name of 1 likes: 1');

    // The load itself never ends.
    await server.respond();
    expect(await settledState(refetched)).toBe('resolved');
    expect(page.root.textContent).toBe('Name of 2 likes: 1');
  });

  it('requests the variables on the screen while the next ones are still loading themselves', async () => {
    const server = createServer();
    await server.query(GetUser, { id: '6' });
    const next = Promise.withResolvers<string>();
    const [isNext, setIsNext] = createSignal(false);
    const id = createRoot(() => createMemo(() => (isNext() ? next.promise : Promise.resolve('5'))));
    const page = openUser(server.client, undefined, id);
    await tick();
    await server.respond();
    expect(page.root.textContent).toBe('Name of 5 likes: 1');
    server.requests.length = 0;

    setIsNext(true);
    await tick();
    const refetched = page.query.refetch();
    await server.respond();
    expect(server.requests).toEqual(['GetUser:{"id":"5"}']);
    expect(await settledState(refetched)).toBe('waiting');

    // The cache has the next ones, so nobody requests them.
    next.resolve('6');
    await tick();
    expect(await settledState(refetched)).toBe('resolved');
    expect(page.root.textContent).toBe('Name of 6 likes: 1');
    expect(server.requests).toHaveLength(1);
  });

  it('requests at once while another query is loading with the same variables', async () => {
    for (const exchanges of [withCache, withoutCache, withDedup]) {
      const server = createServer(exchanges);
      const [id, setId] = createSignal('1');
      const page = openUser(server.client, undefined, id);
      const other = openPage(
        server.client,
        () => createQuery(GetCredits, () => ({ id: id() })),
        (data) => `credits: ${data.credits.length}`,
      );
      await server.respond();
      await server.respond({ credits: [] });

      setId('2');
      await server.respond();
      const load = await server.next();
      server.user.likes = 9;
      const refetched = page.query.refetch();
      await server.respond();
      expect(server.requests.at(-1)).toBe('GetUser:{"id":"2"}');
      expect(server.requests).toHaveLength(5);

      // Solid shows the change of the variables everywhere at once, so the answer cannot be read before that.
      expect(page.root.textContent).toBe('Name of 1 likes: 1');
      expect(await settledState(refetched)).toBe('waiting');
      server.waiting.push(load);
      await server.respond({ credits: [] });
      expect(await settledState(refetched)).toBe('resolved');
      expect(page.root.textContent).toBe('Name of 2 likes: 9');
      expect(other.root.textContent).toBe('credits: 0');
    }
  });

  it('works in an effect that runs again meanwhile', async () => {
    const server = createServer();
    const [version, setVersion] = createSignal(0);
    const refetches: Promise<void>[] = [];
    const page = openPage(
      server.client,
      () => {
        const query = createQuery(GetUser, () => ({ id: '1' }));
        createEffect(version, (current) => {
          if (current > 0) refetches.push(query.refetch());
        });
        return query;
      },
      showUser,
    );
    await server.respond();

    setVersion(1);
    flush();
    setVersion(2);
    flush();
    await tick();
    expect(server.requests).toHaveLength(3);

    server.user.likes = 9;
    await server.respond();
    await server.respond();
    expect(await settledState(Promise.all(refetches))).toBe('resolved');
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
  });

  it('settles when the component is gone before the new data is readable', async () => {
    // `dedupExchange` answers later even from the cache, so the component is still waiting for the data by then.
    const { server, page } = await openLoadedUser('dedupExchange in front of the cache');

    const refetched = page.query.refetch();
    const { operation, answer } = await server.next();
    answer.resolve(answerUser(operation));
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    page.dispose();

    expect(await settledState(refetched)).toBe('resolved');
  });

  it('never lets cache-only request again by itself', async () => {
    const { server, page } = await openLoadedUser('cache-only');
    const refetched = page.query.refetch();
    await server.respond();
    await refetched;
    expect(server.requests).toHaveLength(1);

    server.client.extension('cache').invalidate({ __typename: 'User', id: '1' });
    await tick();
    expect(server.requests).toHaveLength(1);
  });

  it.each([
    ['cacheExchange', withCache],
    ['no cacheExchange', withoutCache],
    ['dedupExchange', withDedup],
  ])('sends a @required violation to the error boundary: %s', async (_name, exchanges) => {
    const server = createServer(exchanges);
    const page = openPage(
      server.client,
      () => createQuery(GetRequiredUser, () => ({ id: '1' })),
      (data) => data.user?.name,
    );
    await server.respond({ user: { __typename: 'User', id: '1', name: 'Alice' } });

    const refetched = page.query.refetch();
    await server.respond({ user: { __typename: 'User', id: '1', name: null } });

    await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
    expect(page.root.textContent).toBe('failed');
  });

  it.each([
    ['cacheExchange', [cacheExchange({ fetchPolicy: 'network-only' })]],
    ['dedupExchange', [dedupExchange(), cacheExchange({ fetchPolicy: 'network-only' })]],
  ])(
    'sends a @required violation to the error boundary when only the cache is network-only: %s',
    async (_name, own) => {
      const server = createServer((http) => [...own, http]);
      const page = openPage(
        server.client,
        () => createQuery(GetRequiredUser, () => ({ id: '1' })),
        (data) => data.user?.name,
      );
      await server.respond({ user: { __typename: 'User', id: '1', name: 'Alice' } });

      const refetched = page.query.refetch();
      await server.respond({ user: { __typename: 'User', id: '1', name: null } });

      await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
      expect(page.root.textContent).toBe('failed');
    },
  );

  it.each(['failed', 'still out'])(
    'sends a @required violation to the error boundary over initialData whose load is: %s',
    async (load) => {
      const server = createServer();
      const initialData = { user: { __typename: 'User' as const, id: '1', name: 'Seed' } };
      const page = openPage(
        server.client,
        () =>
          createQuery(
            GetRequiredUser,
            () => ({ id: '1' }),
            () => ({ initialData }),
          ),
        (data) => data.user?.name,
      );
      await (load === 'failed' ? server.fail() : server.next());
      expect(page.root.textContent).toBe('Seed');

      const refetched = page.query.refetch();
      await server.respond({ user: { __typename: 'User', id: '1', name: null } });

      await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
      expect(page.root.textContent).toBe('failed');
    },
  );

  it('replaces the error of a failed first load with a @required violation', async () => {
    const server = createServer();
    const page = openPage(
      server.client,
      () => createQuery(GetRequiredUser, () => ({ id: '1' })),
      (data) => data.user?.name,
    );
    await server.fail();

    const refetched = page.query.refetch();
    await server.respond({ user: { __typename: 'User', id: '1', name: null } });

    await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
    expect((page.error as AggregatedError).errors.map((error) => isExchangeError(error, 'required'))).toEqual([true]);
  });

  it.each([
    ['cacheExchange', withCache],
    ['no cacheExchange', withoutCache],
    ['dedupExchange', withDedup],
  ])('sends a @required violation of a skipped query to the error boundary: %s', async (_name, exchanges) => {
    const server = createServer(exchanges);
    const [skip, setSkip] = createSignal(false);
    const page = openPage(
      server.client,
      () =>
        createQuery(
          GetRequiredUser,
          () => ({ id: '1' }),
          () => ({ skip: skip() }),
        ),
      (data) => data?.user?.name,
    );
    await server.respond({ user: { __typename: 'User', id: '1', name: 'Alice' } });
    setSkip(true);
    await tick();
    expect(page.root.textContent).toBe('Alice');

    const refetched = page.query.refetch();
    await server.respond({ user: { __typename: 'User', id: '1', name: null } });

    await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
    expect(page.root.textContent).toBe('failed');
  });

  it('keeps the data of a skipped query when it fails', async () => {
    for (const exchanges of [withCache, withoutCache, withDedup]) {
      const server = createServer(exchanges);
      const [skip, setSkip] = createSignal(false);
      const page = openUser(server.client, () => ({ skip: skip() }));
      await server.respond();
      setSkip(true);
      await tick();

      const refetched = page.query.refetch();
      await server.fail();

      await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
      expect(page.root.textContent).toBe('Name of 1 likes: 1');
      expect(server.requests).toHaveLength(2);
    }
  });

  it('sends no other request when it fails and only initialData is there', async () => {
    const server = createServer();
    const page = openUser(server.client, () => ({ initialData: createUser(0) }));
    await server.fail();

    const refetched = page.query.refetch();
    await server.fail();

    await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
    await tick();
    expect(page.root.textContent).toBe('Name of 1 likes: 0');
    expect(server.requests).toHaveLength(2);
  });

  it('settles when the component of a query with a signal is gone', async () => {
    for (const exchanges of [withCache, withoutCache, withDedup]) {
      const server = createServer(exchanges);
      const { signal } = new AbortController();
      const page = openUser(server.client, () => ({ signal }));
      await server.respond();

      const refetched = page.query.refetch();
      await tick();
      page.dispose();
      expect(await settledState(refetched)).toBe('resolved');
    }
  });

  it('leaves the error of a load with other variables to the error boundary', async () => {
    const server = createServer(withoutCache);
    const [id, setId] = createSignal('1');
    const page = openUser(server.client, undefined, id);
    await server.respond();

    const refetched = page.query.refetch();
    const refetch = await server.next();
    setId('2');
    await server.fail();
    expect(page.root.textContent).toBe('failed');

    server.waiting.push(refetch);
    await server.respond();
    expect(await settledState(refetched)).toBe('resolved');
    expect(page.root.textContent).toBe('failed');
  });

  it('rejects when it fails after the variables changed', async () => {
    const server = createServer();
    const [id, setId] = createSignal('1');
    const page = openUser(server.client, undefined, id);
    await server.respond();

    const refetched = page.query.refetch();
    const refetch = await server.next();
    setId('2');
    await server.respond();
    server.waiting.push(refetch);
    await server.fail();

    await expect(refetched).rejects.toBeInstanceOf(AggregatedError);
    expect(page.root.textContent).toBe('Name of 2 likes: 1');
  });

  it('never shows the error of a refetch for other variables, whenever they change', async () => {
    for (let delay = 0; delay < 16; delay += 1) {
      const server = createServer(withCache);
      const [id, setId] = createSignal('1');
      const page = openUser(server.client, () => ({ fetchPolicy: 'cache-and-network' }), id);
      await server.respond();

      void page.query.refetch();
      const { answer } = await server.next();
      answer.reject(new Error('Offline'));
      for (let i = 0; i < delay; i += 1) await Promise.resolve();
      setId('2');
      await server.respond();

      expect(page.root.textContent).toBe('Name of 2 likes: 1');
      page.dispose();
    }
  });

  it('does not hold back an update made at any time around it', async () => {
    for (const exchanges of [withCache, withoutCache, withDedup]) {
      for (let delay = 0; delay < 12; delay += 1) {
        const server = createServer(exchanges);
        const [other, setOther] = createSignal('before');
        const page = openPage(
          server.client,
          () => createQuery(GetUser, () => ({ id: '1' })),
          (data) => `${other()} ${showUser(data)}`,
        );
        await server.respond();

        void page.query.refetch();
        for (let i = 0; i < delay; i += 1) await Promise.resolve();
        setOther('after');
        await tick();
        expect(page.root.textContent).toBe('after Name of 1 likes: 1');
        page.dispose();
      }
    }
  });

  it('does nothing once the component is gone', async () => {
    for (const exchanges of [withCache, withoutCache]) {
      const server = createServer(exchanges);
      const page = openUser(server.client);
      await server.respond();
      page.dispose();

      expect(await settledState(page.query.refetch())).toBe('resolved');
      expect(server.requests).toHaveLength(1);
    }
  });

  it('keeps the metadata of the result without a cache subscription', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createQuery(mockQuery), client);
    subjects.query.next(makeResult({ id: 'a' }, { metadata: { cache: { stale: true } } }));
    await tick();

    const metadata = { cache: { stale: false } };
    const refetched = result.current.refetch();
    await tick();
    subjects.query.next(makeResult({ id: 'a' }, { metadata }));
    await refetched;

    expect(result.current.metadata).toEqual(metadata);
    dispose();
  });

  it('keeps listening to an exchange that pushes results without a cache', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createQuery(mockQuery), client);
    subjects.query.next(makeResult({ id: 'a', name: 'first' }));
    await tick();

    const refetched = result.current.refetch();
    await tick();
    expect(result.current.data).toEqual({ id: 'a', name: 'first' });
    subjects.query.next(makeResult({ id: 'a', name: 'second' }));
    await refetched;
    expect(result.current.data).toEqual({ id: 'a', name: 'second' });

    subjects.query.next(makeResult({ id: 'a', name: 'pushed' }));
    await tick();
    expect(result.current.data).toEqual({ id: 'a', name: 'pushed' });
    dispose();
  });

  it('does not hold back other updates while it waits', async () => {
    for (const exchanges of [withCache, withoutCache, withDedup]) {
      const server = createServer(exchanges);
      const [other, setOther] = createSignal('before');
      const page = openPage(
        server.client,
        () => createQuery(GetUser, () => ({ id: '1' })),
        (data) => `${other()} ${showUser(data)}`,
      );
      await server.respond();

      void page.query.refetch();
      await tick();
      setOther('after');
      await tick();
      expect(page.root.textContent).toBe('after Name of 1 likes: 1');
      expect(isPending(() => page.query.data)).toBe(false);
    }
  });

  it.each([
    ['cacheExchange', withCache],
    ['no cacheExchange', withoutCache],
    ['dedupExchange', withDedup],
  ])('rejects with the reason when the signal is aborted: %s', async (_name, exchanges) => {
    const server = createServer(exchanges);
    const controller = new AbortController();
    const reason = new Error('Cancelled');
    const page = openUser(server.client, () => ({ signal: controller.signal }));
    await server.respond();

    const refetched = page.query.refetch();
    await server.next();
    controller.abort(reason);
    await expect(refetched).rejects.toBe(reason);

    await expect(page.query.refetch()).rejects.toBe(reason);
    expect(page.root.textContent).toBe('Name of 1 likes: 1');
    expect(server.requests).toHaveLength(2);
  });

  it('works in a browser without AbortSignal.any', async () => {
    const any = vi.spyOn(AbortSignal, 'any').mockImplementation(() => {
      throw new TypeError('AbortSignal.any is not a function');
    });
    try {
      const { server, page } = await openLoadedUser('cache-first');
      server.user.likes = 9;
      const refetched = page.query.refetch();
      await server.respond();

      expect(await settledState(refetched)).toBe('resolved');
      expect(page.root.textContent).toBe('Name of 1 likes: 9');
    } finally {
      any.mockRestore();
    }
  });

  it('passes the options of the query on, except for the policy', async () => {
    const { signal } = new AbortController();
    const metadata = { cache: {}, dedup: { skip: false } };
    const options = { metadata, signal, fetchPolicy: 'cache-and-network' as const };
    const requested = { metadata: { cache: {}, dedup: { skip: true } }, signal, fetchPolicy: 'network-only' };

    for (const [exchanges, expected] of [
      // The second one reads the answer from the cache.
      [withCache, [requested, { ...requested, fetchPolicy: 'cache-first' }]],
      [withoutCache, [requested]],
    ] as const) {
      const server = createServer(exchanges);
      const execute = vi.spyOn(server.client, 'executeQuery');
      const page = openUser(server.client, () => options);
      await server.respond();
      execute.mockClear();

      const refetched = page.query.refetch();
      await server.respond();
      await refetched;

      expect(execute.mock.calls).toEqual(expected.map((item) => [GetUser, { id: '1' }, item]));
    }
  });
});

describe('refetch behind dedupExchange', () => {
  const openBoth = async (first: FetchPolicy, second: FetchPolicy) => {
    const server = createServer(withDedup);
    const other = openUser(server.client, () => ({ fetchPolicy: first }));
    await server.respond();
    const page = openUser(server.client, () => ({ fetchPolicy: second }));
    await tick();
    await tick();
    if (server.waiting.length > 0) await server.respond();
    expect(page.root.textContent).toBe('Name of 1 likes: 1');
    server.requests.length = 0;

    return { server, page, other };
  };

  it.each([
    ['cache-first', 'cache-first'],
    ['cache-first', 'cache-and-network'],
    ['cache-first', 'network-only'],
    ['network-only', 'cache-first'],
    ['network-only', 'network-only'],
  ] as const)('shows the answer when another component has the same query: %s, %s', async (first, second) => {
    const { server, page, other } = await openBoth(first, second);

    server.user.likes = 9;
    const read = page.query.refetch().then(() => page.query.data?.user?.likes);
    await server.respond();

    expect(await read).toBe(9);
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
    expect(server.requests).toHaveLength(1);

    server.user.likes = 10;
    const again = page.query.refetch().then(() => page.query.data?.user?.likes);
    await server.respond();
    expect(await again).toBe(10);
    expect(other.root.textContent).toBe(`Name of 1 likes: ${first === 'network-only' ? 1 : 10}`);
  });

  it('gets its answer when another component starts the same query after an update', async () => {
    const { server, page } = await openBoth('cache-first', 'cache-first');

    const refetched = page.query.refetch();
    const request = await server.next();
    await server.like('1');
    openUser(server.client, () => ({ fetchPolicy: 'cache-and-network' }));
    server.waiting.push(await server.next(), request);
    server.user.likes = 9;
    await server.respond();
    await server.respond();

    expect(await settledState(refetched)).toBe('resolved');
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
  });

  it.each([
    ['cache-first', false],
    ['cache-and-network', false],
    ['network-only', false],
    ['cache-first', true],
    ['cache-and-network', true],
    ['network-only', true],
  ] as const)(
    'waits for the server when a mutation lands meanwhile: %s, optimistic: %s',
    async (fetchPolicy, isOptimistic) => {
      const { server, page } = await openBoth('cache-first', fetchPolicy);

      const refetched = page.query.refetch();
      const request = await server.next();
      await server.like(
        '1',
        isOptimistic
          ? { metadata: { cache: { optimisticResponse: { likeUser: { __typename: 'User', id: '1', likes: 50 } } } } }
          : undefined,
      );
      expect(await settledState(refetched)).toBe('waiting');
      expect(page.root.textContent).toBe(`Name of 1 likes: ${fetchPolicy === 'network-only' ? 1 : 2}`);

      server.user.likes = 9;
      server.waiting.push(request);
      await server.respond();
      await refetched;
      expect(page.root.textContent).toBe('Name of 1 likes: 9');
    },
  );

  it.each(['cache-first', 'network-only'] as const)(
    'waits for the server when the cache is invalidated meanwhile: %s',
    async (fetchPolicy) => {
      const { server, page } = await openBoth('cache-first', 'cache-first');
      const own = openUser(server.client, () => ({ fetchPolicy }));
      await tick();
      await tick();
      while (server.waiting.length > 0) await server.respond();

      const refetched = own.query.refetch();
      const request = await server.next();
      // The query that follows the cache now hands out the old data, marked as stale.
      server.client.extension('cache').invalidate({ __typename: 'User', id: '1' });
      expect(await settledState(refetched)).toBe('waiting');

      server.user.likes = 9;
      server.waiting.push(request);
      while (server.waiting.length > 0) await server.respond();
      await refetched;
      expect(own.root.textContent).toBe('Name of 1 likes: 9');
      expect(page.root.textContent).toMatch(/^Name of 1 likes: /);
    },
  );

  it('waits for the server when every query of the app skips deduplication', async () => {
    const server = createServer(withDedup);
    const options = () => ({ metadata: { dedup: { skip: true } } });
    openUser(server.client, options);
    await server.respond();
    const page = openUser(server.client, options);
    await tick();
    await tick();

    const refetched = page.query.refetch();
    const request = await server.next();
    await server.like('1');
    expect(await settledState(refetched)).toBe('waiting');

    server.user.likes = 9;
    server.waiting.push(request);
    await server.respond();
    await refetched;
    expect(page.root.textContent).toBe('Name of 1 likes: 9');
  });

  it('never shows undefined when an update arrives before there is data', async () => {
    const server = createServer(withDedup);
    await server.query(GetUser, { id: '1' });
    openUser(server.client);
    await tick();
    await tick();
    const page = openUser(server.client, () => ({ fetchPolicy: 'network-only' }));
    await server.fail();
    expect(page.root.textContent).toBe('failed');

    const refetched = page.query.refetch();
    const request = await server.next();
    await server.like('1');
    expect(page.root.textContent).toBe('failed');
    expect(await settledState(refetched)).toBe('waiting');

    server.waiting.push(request);
    await server.respond();
    await refetched;
    expect(page.root.textContent).toBe('Name of 1 likes: 2');
  });
});

describe('createQuery when the cache is cleared', () => {
  const clear = (client: Client) => client.extension('cache').clear();

  const openAlice = async (options?: Accessor<CreateQueryOptions<typeof GetUser>>) => {
    const server = createServer(withDedup);
    server.user.name = 'Alice';
    const page = openUser(server.client, options);
    await (options?.().fetchPolicy === 'cache-only' ? server.query(GetUser, { id: '1' }) : server.respond());
    await tick();
    expect(page.root.textContent).toBe('Alice likes: 1');
    server.user.name = 'Bob';
    return { server, page };
  };

  it('waits for the result of a new request, without holding back other updates', async () => {
    const { server, page } = await openAlice();
    const [token, setToken] = createSignal<string | null>('token');
    const other = document.createElement('div');
    cleanups.push(render(() => <p>{token() ?? 'logged out'}</p>, other));
    const pending: boolean[] = [];
    cleanups.push(
      createRoot((dispose) => {
        createEffect(
          () => isPending(() => page.query.data),
          (value) => void pending.push(value),
        );
        return dispose;
      }),
    );
    flush();

    setToken(null);
    clear(server.client);
    flush();
    await tick();
    expect(other.textContent).toBe('logged out');
    expect(pending.at(-1)).toBe(true);
    // As with new variables, the page stays as it is until there is a result.
    expect(page.root.textContent).toBe('Alice likes: 1');

    await server.respond();
    expect(page.root.textContent).toBe('Bob likes: 1');
    expect(pending.at(-1)).toBe(false);
    expect(server.requests).toHaveLength(2);

    await server.like('1');
    expect(page.root.textContent).toBe('Bob likes: 2');
  });

  it('shows the fallback of a component that is created meanwhile', async () => {
    const { server } = await openAlice();
    clear(server.client);

    const page = openUser(server.client);
    expect(page.root.textContent).toBe('loading');

    await server.respond();
    expect(page.root.textContent).toBe('Bob likes: 1');
  });

  it('hides the old data at once when the component goes away with the login', async () => {
    const server = createServer(withDedup);
    const [token, setToken] = createSignal<string | null>('token');
    const View = () => {
      const query = createQuery(GetUser, () => ({ id: '1' }));
      return <p>{showUser(query.data)}</p>;
    };
    const root = document.createElement('div');
    cleanups.push(
      render(
        () => (
          <ClientProvider client={server.client}>
            <Loading fallback={<p>loading</p>}>
              <Show when={token()} fallback={<p>login</p>}>
                <View />
              </Show>
            </Loading>
          </ClientProvider>
        ),
        root,
      ),
    );
    await server.respond();
    expect(root.textContent).toBe('Name of 1 likes: 1');

    setToken(null);
    flush();
    clear(server.client);

    expect(root.textContent).toBe('login');
    await tick();
    expect(server.requests).toHaveLength(1);
  });

  it('drops the old data when the new request fails', async () => {
    const { server, page } = await openAlice();
    clear(server.client);

    await server.fail();

    expect(page.root.textContent).toBe('failed');
  });

  it('shows the current initialData until there is a result', async () => {
    const withName = (name: string) =>
      ({ user: { __typename: 'User', id: '1', name, likes: 0 } }) as DataOf<typeof GetUser>;
    const [initialData, setInitialData] = createSignal(withName('Somebody'));
    const { server, page } = await openAlice(() => ({ initialData: initialData() }));
    setInitialData(withName('Nobody'));
    flush();

    clear(server.client);
    await tick();
    expect(page.root.textContent).toBe('Nobody likes: 0');

    await server.respond();
    expect(page.root.textContent).toBe('Bob likes: 1');
  });

  it('fails with cache-only, until the data is cached again', async () => {
    const { server, page } = await openAlice(() => ({ fetchPolicy: 'cache-only' }));

    clear(server.client);
    await tick();
    expect(page.root.textContent).toBe('failed');

    await server.query(GetUser, { id: '1' });
    page.reset();
    flush();
    expect(page.root.textContent).toBe('Bob likes: 1');
  });
});
