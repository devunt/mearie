import { afterEach, describe, it, expect, expectTypeOf, type Mock } from 'vitest';
import {
  Errored,
  For,
  Loading,
  Show,
  action,
  createEffect,
  createMemo,
  createSignal,
  createStore,
  flush,
  isPending,
  type Accessor,
} from 'solid-js';
import { isSafeError, render, type JSX } from '@solidjs/web';
import { fromValue, makeSubject, pipe, tap, type Sink, type Subscription } from '@mearie/core/stream';
import type { Artifact, Client, DataOf, Exchange, FragmentRefs, OperationResult, VariablesOf } from '@mearie/core';
import { AggregatedError, ExchangeError, cacheExchange, isAggregatedError, isExchangeError } from '@mearie/core';
import { ClientProvider } from './client-provider.ts';
import { createFragment, type Fragment, type FragmentList, type OptionalFragment } from './create-fragment.ts';
import { createQuery, type Query } from './create-query.ts';
import { answerUser } from './ssr-fixtures.tsx';
import { GetCredits, GetUserCard, GetUserCards, LikeUser, Money, RequiredCard, UserCard } from './test-schema.ts';
import { createMockClient, createTestClient, makeResult, mockFragment, renderPrimitive, tick } from './test-utils.tsx';

const FragmentRefKey = '__fragmentRef' as const;
const FragmentVarsKey = '__fragmentVars' as const;

const createFragmentRef = <T extends string = 'TestFragment'>(name: T = 'TestFragment' as T) => ({
  ' $fragmentRefs': { [name]: true as const } as Record<T, true>,
});

const createSyncFragmentClient = (initialResult: OperationResult) => {
  const { client } = createMockClient();
  const subject = makeSubject<OperationResult>();

  (client.executeFragment as unknown as Mock).mockImplementation(() => (sink: Sink<OperationResult>): Subscription => {
    sink.next(initialResult);
    const sub = subject.source(sink);
    return sub;
  });

  return { client, subject };
};

describe('createFragment', () => {
  it('should read a single fragment ref', () => {
    const ref = createFragmentRef();
    const initialResult = makeResult({ id: '1', name: 'Alice' });
    const { client } = createSyncFragmentClient(initialResult);

    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, () => ref), client);

    expect(result.current.data).toEqual({ id: '1', name: 'Alice' });
    dispose();
  });

  it('should read an array of fragment refs', () => {
    const refs = [createFragmentRef(), createFragmentRef()];
    const initialResult = makeResult([
      { id: '1', name: 'Alice' },
      { id: '2', name: 'Bob' },
    ]);
    const { client } = createSyncFragmentClient(initialResult);

    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, () => refs), client);

    expect(result.current.data).toEqual([
      { id: '1', name: 'Alice' },
      { id: '2', name: 'Bob' },
    ]);
    dispose();
  });

  it('should return null for null/undefined ref', () => {
    const { client } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, () => null), client);

    expect(result.current.data).toBeNull();
    dispose();
  });

  it('gives fields that cannot be written to', () => {
    type Card = DataOf<typeof UserCard>;
    type Fields<TData> = { readonly data: TData; readonly metadata: OperationResult['metadata'] };

    expectTypeOf<Fragment<typeof UserCard>>().toEqualTypeOf<Fields<Card>>();
    expectTypeOf<FragmentList<typeof UserCard>>().toEqualTypeOf<Fields<Card[]>>();
    expectTypeOf<OptionalFragment<typeof UserCard>>().toEqualTypeOf<Fields<Card | null>>();
  });

  it('should throw when fragment data is not found', () => {
    // eslint-disable-next-line unicorn/no-useless-undefined
    const initialResult = makeResult(undefined);
    const { client } = createSyncFragmentClient(initialResult);

    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, () => createFragmentRef()), client);

    expect(() => result.current.data).toThrow('Fragment data not found');
    dispose();
  });

  it('should leave out errors other than violations of @required, which may carry details of the server', () => {
    const errors = [{ message: 'Bad gateway at 10.0.0.1' }];
    const read = (data: unknown) => {
      const { client } = createSyncFragmentClient(makeResult(data, { errors }));
      const { result, dispose } = renderPrimitive(
        () => createFragment(mockFragment, () => createFragmentRef()),
        client,
      );
      cleanups.push(dispose);
      return result.current.data;
    };

    expect(read({ id: '1' })).toEqual({ id: '1' });
    // eslint-disable-next-line unicorn/no-useless-undefined
    expect(() => read(undefined)).toThrow('Fragment data not found');
  });

  it('should leave them out of the error of a violation, too', () => {
    const violation = new ExchangeError("Required field '.name' is null", { exchangeName: 'required' });
    const other = new ExchangeError('Bad gateway', { exchangeName: 'gateway', extensions: { upstream: '10.0.0.1' } });
    const answer = { ...makeResult({ id: '1', name: null }), errors: [other, violation] };
    const { client } = createSyncFragmentClient(answer);

    const page = openPage(client, () => {
      const fragment = createFragment(mockFragment, () => createFragmentRef());
      return <p>{JSON.stringify(fragment.data)}</p>;
    });

    expect(page.root.textContent).toBe('failed');
    expect((page.error as AggregatedError).errors).toEqual([violation]);
  });

  it('should update on patch-based changes', async () => {
    const initialResult = makeResult({ id: '1', name: 'Alice' });
    const { client, subject } = createSyncFragmentClient(initialResult);
    const ref = createFragmentRef();

    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, () => ref), client);

    expect(result.current.data).toEqual({ id: '1', name: 'Alice' });

    subject.next(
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

  it('should provide synchronous initial data via peek', () => {
    const ref = createFragmentRef();
    const initialResult = makeResult({ id: '1', name: 'Sync' });
    const { client } = createSyncFragmentClient(initialResult);

    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, () => ref), client);

    expect(result.current.data).toEqual({ id: '1', name: 'Sync' });
    dispose();
  });

  it('should expose metadata', () => {
    const ref = createFragmentRef();
    const testMetadata = { cache: { stale: true } };
    const initialResult = makeResult({ id: '1' }, { metadata: testMetadata });
    const { client } = createSyncFragmentClient(initialResult);

    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, () => ref), client);

    expect(result.current.metadata).toEqual(testMetadata);
    dispose();
  });
});

const withFragmentMock = () => {
  const { client, subjects } = createMockClient();
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const executeFragment = client.executeFragment as unknown as Mock;
  return { client, subjects, executeFragment };
};

const createIdentityRef = (storageKey: string) =>
  ({ [FragmentRefKey]: storageKey }) as unknown as FragmentRefs<'TestFragment'>;

const readStorageKey = (refValue: unknown) => (refValue as Record<string, unknown>)[FragmentRefKey] as string;

const mockByIdentity = (executeFragment: Mock) => {
  executeFragment.mockImplementation((_fragment: unknown, refValue: unknown) => {
    const storageKey = readStorageKey(refValue);
    return fromValue(makeResult({ id: storageKey, name: storageKey === 'Entity:a' ? 'first' : 'second' }));
  });
};

const patchResult = (path: (string | number)[], value: unknown) =>
  makeResult(undefined, { metadata: { cache: { patches: [{ type: 'set', path, value }] } } });

describe('createFragment ref transitions', () => {
  it('serves the new ref data synchronously, never the old ref data', () => {
    const { client, executeFragment } = withFragmentMock();
    mockByIdentity(executeFragment);

    const [target, setTarget] = createSignal(createIdentityRef('Entity:a'));
    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, target), client);

    expect(result.current.data).toEqual({ id: 'Entity:a', name: 'first' });

    setTarget(createIdentityRef('Entity:b'));
    flush();

    expect(result.current.data).toEqual({ id: 'Entity:b', name: 'second' });
    dispose();
  });

  it('never lets a reader that runs before the hook observe the new ref with the old ref data', () => {
    const { client, executeFragment } = withFragmentMock();
    mockByIdentity(executeFragment);

    const [target, setTarget] = createSignal(createIdentityRef('Entity:a'));
    const observed: { id: string; name: string }[] = [];
    let fragment: { data: unknown } | undefined;

    const { dispose } = renderPrimitive(() => {
      // created first, so it is enqueued ahead of everything createFragment builds
      createMemo(() => {
        const id = readStorageKey(target());
        observed.push({ id, name: fragment ? (fragment.data as { name: string }).name : 'none' });
      });

      fragment = createFragment(mockFragment, target) as { data: unknown };
      return fragment;
    }, client);

    setTarget(createIdentityRef('Entity:b'));
    flush();

    expect(observed).not.toContainEqual({ id: 'Entity:b', name: 'first' });
    expect(observed).toContainEqual({ id: 'Entity:b', name: 'second' });
    dispose();
  });

  it('throws when a ref transition finds no data in the cache', () => {
    const { client, executeFragment } = withFragmentMock();
    executeFragment.mockImplementation((_fragment: unknown, refValue: unknown) =>
      readStorageKey(refValue) === 'Entity:a'
        ? fromValue(makeResult({ id: 'Entity:a', name: 'first' }))
        : // eslint-disable-next-line unicorn/no-useless-undefined
          fromValue(makeResult(undefined)),
    );

    const [target, setTarget] = createSignal(createIdentityRef('Entity:a'));
    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, target), client);

    expect(result.current.data).toEqual({ id: 'Entity:a', name: 'first' });

    setTarget(createIdentityRef('Entity:b'));
    flush();

    // every read must throw, and never see the data of the previous ref
    expect(() => result.current.data).toThrow('Fragment data not found');
    expect(() => result.current.data).toThrow('Fragment data not found');
    expect(() => result.current.metadata).toThrow('Fragment data not found');

    // and the gate is not latched: a ref that does resolve clears it
    setTarget(createIdentityRef('Entity:a'));
    flush();

    expect(result.current.data).toEqual({ id: 'Entity:a', name: 'first' });
    dispose();
  });

  it('does not resubscribe when a re-projection replaces the ref with the same identity', async () => {
    const { client, subjects, executeFragment } = withFragmentMock();
    executeFragment
      .mockImplementationOnce(() => fromValue(makeResult({ id: '1', name: 'first' })))
      .mockImplementation(() => subjects.fragment.source);

    // a re-projection hands the parent a brand-new ref object with the same identity (see cache/denormalize.ts)
    const createParentRef = (title: string) =>
      ({ [FragmentRefKey]: 'Entity:a', title }) as unknown as FragmentRefs<'TestFragment'>;

    const [target, setTarget] = createSignal(createParentRef('before'));
    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, target), client);

    expect(result.current.data).toEqual({ id: '1', name: 'first' });
    expect(executeFragment).toHaveBeenCalledTimes(2);

    setTarget(createParentRef('after'));
    flush();

    // the sibling field is not part of the identity: no key change, so no re-read and no resubscription
    expect(executeFragment).toHaveBeenCalledTimes(2);

    subjects.fragment.next(patchResult(['name'], 'second'));
    await tick();

    expect(result.current.data).toEqual({ id: '1', name: 'second' });
    dispose();
  });

  it('does not re-key when an unrelated field of the parent store node is patched', async () => {
    const { client, subjects, executeFragment } = withFragmentMock();
    executeFragment
      .mockImplementationOnce(() => fromValue(makeResult({ id: '1', name: 'first' })))
      .mockImplementation(() => subjects.fragment.source);

    const [parentNode, setParentNode] = createStore<Record<string, unknown>>({
      [FragmentRefKey]: 'Entity:a',
      title: 'before',
    });

    const { result, dispose } = renderPrimitive(
      () => createFragment(mockFragment, () => parentNode as unknown as FragmentRefs<'TestFragment'>),
      client,
    );

    expect(result.current.data).toEqual({ id: '1', name: 'first' });
    expect(executeFragment).toHaveBeenCalledTimes(2);

    setParentNode((draft) => {
      draft.title = 'after';
    });
    flush();

    // the key memo reads only the storage key and this fragment's own arguments off the parent's store
    // node, so a sibling leaf patch is not one of its dependencies
    expect(executeFragment).toHaveBeenCalledTimes(2);

    subjects.fragment.next(patchResult(['name'], 'second'));
    await tick();

    expect(result.current.data).toEqual({ id: '1', name: 'second' });
    dispose();
  });

  it('resubscribes when only the fragment arguments change', () => {
    const { client, executeFragment } = withFragmentMock();
    executeFragment.mockImplementation((_fragment: unknown, refValue: unknown) => {
      const vars = (refValue as Record<string, Record<string, { limit: number }> | undefined>)[FragmentVarsKey]?.[
        mockFragment.name
      ];
      return fromValue(makeResult({ id: 'Entity:a', limit: vars?.limit ?? 0 }));
    });

    const createVarsRef = (limit: number) =>
      ({
        [FragmentRefKey]: 'Entity:a',
        [FragmentVarsKey]: { [mockFragment.name]: { limit } },
      }) as unknown as FragmentRefs<'TestFragment'>;

    const [target, setTarget] = createSignal(createVarsRef(10));
    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, target), client);

    expect(result.current.data).toEqual({ id: 'Entity:a', limit: 10 });
    expect(executeFragment).toHaveBeenCalledTimes(2);

    setTarget(createVarsRef(20));
    flush();

    expect(result.current.data).toEqual({ id: 'Entity:a', limit: 20 });
    // the read-through for the reader that sees the new arguments, then the resubscription
    expect(executeFragment).toHaveBeenCalledTimes(4);
    dispose();
  });

  it('re-keys a keyless ref when its content changes', () => {
    const { client, executeFragment } = withFragmentMock();
    // faithful echo branch: keyless refs get a one-shot result carrying the ref itself, with no cache
    // listener. The echo copies the ref so the emission never carries a store proxy back into the store.
    executeFragment.mockImplementation((_fragment: unknown, refValue: unknown) =>
      fromValue(makeResult({ ...(refValue as Record<string, unknown>) })),
    );

    const [box, setBox] = createStore<{ title: string }>({ title: 'before' });
    const { result, dispose } = renderPrimitive(
      () => createFragment(mockFragment, () => box as unknown as FragmentRefs<'TestFragment'>),
      client,
    );

    expect(result.current.data).toEqual({ title: 'before' });
    expect(executeFragment).toHaveBeenCalledTimes(2);

    setBox((draft) => {
      draft.title = 'after';
    });
    flush();

    // a keyless ref has no identity to key by, so its content is the identity and must be read deeply
    expect(result.current.data).toEqual({ title: 'after' });
    expect(executeFragment).toHaveBeenCalledTimes(4);
    dispose();
  });

  it('re-keys a keyless ref when nothing but a class scalar in it changes', () => {
    const createRef = (amount: number) => ({ id: '1', balance: new Money(amount), ...createFragmentRef() });
    const { client } = createTestClient({ resolve: answerUser });
    const [ref, setRef] = createSignal(createRef(1));
    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, ref), client);
    const readBalance = () => (result.current.data as { balance: Money }).balance.format();
    expect(readBalance()).toBe('1');

    setRef(createRef(2));
    flush();
    expect(readBalance()).toBe('2');
    dispose();
  });

  it('keys a list by element identity and order', () => {
    const { client, executeFragment } = withFragmentMock();
    executeFragment.mockImplementation((_fragment: unknown, refValue: unknown) =>
      fromValue(makeResult((refValue as unknown[]).map((element) => ({ id: readStorageKey(element) })))),
    );

    const [order, setOrder] = createSignal(['Entity:a', 'Entity:b']);
    const { result, dispose } = renderPrimitive(
      () => createFragment(mockFragment, () => order().map((storageKey) => createIdentityRef(storageKey))),
      client,
    );

    expect(result.current.data).toEqual([{ id: 'Entity:a' }, { id: 'Entity:b' }]);
    expect(executeFragment).toHaveBeenCalledTimes(2);

    // a new array of new element objects with the same identities is the same list
    setOrder(['Entity:a', 'Entity:b']);
    flush();

    expect(executeFragment).toHaveBeenCalledTimes(2);

    setOrder(['Entity:b', 'Entity:a']);
    flush();

    expect(result.current.data).toEqual([{ id: 'Entity:b' }, { id: 'Entity:a' }]);
    expect(executeFragment).toHaveBeenCalledTimes(4);
    dispose();
  });

  it('clears to null atomically for optional fragments', () => {
    const { client, executeFragment } = withFragmentMock();
    mockByIdentity(executeFragment);

    const [target, setTarget] = createSignal<FragmentRefs<'TestFragment'> | null>(createIdentityRef('Entity:a'));
    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, target), client);

    expect(result.current.data).toEqual({ id: 'Entity:a', name: 'first' });

    setTarget(null);
    flush();

    expect(result.current.data).toBeNull();
    expect(result.current.metadata).toBeUndefined();
    dispose();
  });
});

describe('createFragment fine-grained reactivity', () => {
  it('serves the new root when a root-level set patch replaces the payload', async () => {
    const initialResult = makeResult({ id: '1', name: 'first' });
    const { client, subject } = createSyncFragmentClient(initialResult);
    const ref = createFragmentRef();

    const { result, dispose } = renderPrimitive(() => createFragment(mockFragment, () => ref), client);

    expect(result.current.data).toEqual({ id: '1', name: 'first' });

    subject.next(patchResult([], { id: '2', name: 'second' }));
    await tick();

    expect(result.current.data).toEqual({ id: '2', name: 'second' });

    // and the replaced root keeps accepting nested patches
    subject.next(patchResult(['name'], 'third'));
    await tick();

    expect(result.current.data).toEqual({ id: '2', name: 'third' });
    dispose();
  });

  it('re-runs only the effects that read the patched field', async () => {
    const { client, subjects, executeFragment } = withFragmentMock();
    executeFragment
      .mockImplementationOnce(() => fromValue(makeResult({ id: '1', name: 'first', other: 'one' })))
      .mockImplementation(() => subjects.fragment.source);

    const ref = createFragmentRef();
    let nameRuns = 0;
    let otherRuns = 0;
    let seenName: unknown;

    const { result, dispose } = renderPrimitive(() => {
      const fragment = createFragment(mockFragment, () => ref);

      createEffect(
        () => {
          nameRuns += 1;
          return (fragment.data as { name?: string }).name;
        },
        (name) => {
          seenName = name;
        },
      );

      createEffect(
        () => {
          otherRuns += 1;
          return (fragment.data as { other?: string }).other;
        },
        () => {},
      );

      return fragment;
    }, client);
    flush();

    expect(nameRuns).toBe(1);
    expect(otherRuns).toBe(1);
    expect(seenName).toBe('first');

    subjects.fragment.next(patchResult(['other'], 'two'));
    await tick();

    expect(otherRuns).toBe(2);
    expect(nameRuns).toBe(1);
    expect(seenName).toBe('first');

    subjects.fragment.next(patchResult(['name'], 'second'));
    await tick();

    expect(nameRuns).toBe(2);
    expect(seenName).toBe('second');
    expect(otherRuns).toBe(2);
    expect(result.current.data).toEqual({ id: '1', name: 'second', other: 'two' });
    dispose();
  });
});

let cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

/**
 * Renders a page between `<Errored>` and `<Loading>`, and counts how often the fallback was created. `<Loading>` is the
 * inner one unless told otherwise.
 */
const openPage = (client: Client, View: () => JSX.Element, isLoadingOutside = false) => {
  const root = document.createElement('div');
  const page = { root, fallbacks: 0, error: undefined as unknown, reset: () => {}, dispose: () => {} };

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
  const Waiting = (props: { children: JSX.Element }) => (
    <Loading
      fallback={(() => {
        page.fallbacks += 1;
        return <p>loading</p>;
      })()}
    >
      {props.children}
    </Loading>
  );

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

const createUser = (id: string, fields?: { name?: string; likes?: number }) => ({
  __typename: 'User' as const,
  id,
  name: `Name of ${id}`,
  likes: 1,
  balance: 100,
  ...fields,
});

/** A client with a real cache, whose server answers with what the test wrote last. */
const createServer = () => {
  const active = new Set<string>();
  const trackFragments: Exchange = ({ forward }) => ({
    name: 'track',
    io: (ops$) =>
      pipe(
        ops$,
        tap((operation) => {
          if (operation.variant === 'teardown') active.delete(operation.key);
          else if (operation.artifact.kind === 'fragment') active.add(operation.key);
        }),
        forward,
      ),
  });

  let answer: unknown;
  let gate: Promise<void> | undefined;
  let answerLikes = 0;
  const { client } = createTestClient({
    exchanges: (http) => [trackFragments, cacheExchange(), http],
    resolve: (operation) => {
      if (operation.artifact.name === 'LikeUser') return answerUser(operation, { likes: answerLikes });

      const result = { operation, data: answer };
      return gate ? gate.then(() => result) : result;
    },
  });

  return {
    client,
    /** The keys of the fragments that listen to the cache. */
    active,
    /** Writes the answer of the server to the cache, past the component. */
    write: async <T extends Artifact<'query'>>(query: T, variables: VariablesOf<T>, data: unknown): Promise<void> => {
      answer = data;
      await client.query(query as Artifact<'query'>, variables, { fetchPolicy: 'network-only' });
      await tick();
    },
    like: async (id: string, likes: number): Promise<void> => {
      answerLikes = likes;
      await client.mutation(LikeUser, { id });
      await tick();
    },
    /** Makes the next queries wait for the returned function, which answers them with the data. */
    hold: (data: unknown) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      gate = promise;
      answer = data;
      return async () => {
        gate = undefined;
        resolve();
        await tick();
      };
    },
  };
};

type CardData = DataOf<typeof UserCard>;

const showCard = (data: CardData): string => `${data.name} likes: ${data.likes} balance: ${data.balance.format()}`;

const createCardRef = (id: string) =>
  ({ [FragmentRefKey]: `User:${id}`, [FragmentVarsKey]: { UserCard: {} } }) as unknown as FragmentRefs<'UserCard'>;

const Card = (props: { user: FragmentRefs<'UserCard'> }) => {
  const card = createFragment(UserCard, () => props.user);
  return <p>{showCard(card.data)}</p>;
};

describe('createFragment with a parent query', () => {
  const openCard = (client: Client, id: Accessor<string>, onPair?: (ids: readonly unknown[]) => void) =>
    openPage(client, () => {
      const query = createQuery(GetUserCard, () => ({ id: id() }));
      const card = createFragment(UserCard, () => query.data.user);

      createEffect(
        () => [query.data.user?.id, card.data?.id, card.data?.name],
        (ids) => {
          onPair?.(ids);
        },
      );

      return (
        <p>
          {query.data.user?.id} {card.data ? showCard(card.data) : 'nobody'}
        </p>
      );
    });

  it('changes together with the parent query when its variables change', async () => {
    const { client, write, hold } = createServer();
    await write(GetUserCard, { id: '1' }, { user: createUser('1') });
    await write(GetUserCard, { id: 'cached' }, { user: createUser('cached') });

    const [id, setId] = createSignal('1');
    const seen: unknown[] = [];
    const { root } = openCard(client, id, (ids) => seen.push(ids));
    expect(root.textContent).toBe('1 Name of 1 likes: 1 balance: 100');

    const respond = hold({ user: createUser('2') });
    setId('2');
    await tick();
    expect(root.textContent).toBe('1 Name of 1 likes: 1 balance: 100');

    await respond();
    expect(root.textContent).toBe('2 Name of 2 likes: 1 balance: 100');

    setId('cached');
    flush();
    expect(root.textContent).toBe('cached Name of cached likes: 1 balance: 100');
    expect(seen).toEqual([
      ['1', '1', 'Name of 1'],
      ['2', '2', 'Name of 2'],
      ['cached', 'cached', 'Name of cached'],
    ]);
  });

  it('never shows its own fallback', async () => {
    const { client, write, hold } = createServer();
    await write(GetUserCard, { id: '1' }, { user: createUser('1') });

    const [id, setId] = createSignal('1');
    let fallbacks = 0;
    const { root } = openPage(client, () => {
      const query = createQuery(GetUserCard, () => ({ id: id() }));
      return (
        <Show when={query.data.user}>
          {(user) => (
            <Loading
              fallback={(() => {
                fallbacks += 1;
                return 'loading card';
              })()}
            >
              <Card user={user()} />
            </Loading>
          )}
        </Show>
      );
    });
    expect(root.textContent).toBe('Name of 1 likes: 1 balance: 100');

    const respond = hold({ user: createUser('2') });
    setId('2');
    await tick();
    await respond();
    expect(root.textContent).toBe('Name of 2 likes: 1 balance: 100');
    expect(fallbacks).toBe(0);
  });

  it.each([
    ['another entity', '2'],
    ['the same entity', '1'],
  ])('keeps an update that lands while the parent waits for %s', async (_name, next) => {
    const { client, write, like, hold } = createServer();
    await write(GetUserCards, { id: 'a' }, { users: [createUser('1')] });

    const [group, setGroup] = createSignal('a');
    const { root } = openPage(client, () => {
      const query = createQuery(GetUserCards, () => ({ id: group() }));
      const cards = createFragment(UserCard, () => query.data.users);
      return <p>{cards.data.map((card) => showCard(card)).join(', ')}</p>;
    });

    const respond = hold({ users: [createUser(next, { likes: 5 })] });
    setGroup('b');
    await tick();
    await like('1', 5);
    expect(root.textContent).toContain('Name of 1');

    await respond();
    expect(root.textContent).toBe(`Name of ${next} likes: 5 balance: 100`);

    await like(next, 7);
    expect(root.textContent).toBe(`Name of ${next} likes: 7 balance: 100`);
  });

  it('becomes null when the entity is removed while it is shown', async () => {
    const { client, active, write } = createServer();
    await write(GetUserCard, { id: '1' }, { user: createUser('1') });

    const { root } = openCard(client, () => '1');
    await write(GetUserCard, { id: '1' }, { user: null });
    expect(root.textContent).toBe(' nobody');
    expect(active.size).toBe(0);

    await write(GetUserCard, { id: '1' }, { user: createUser('1', { name: 'Back' }) });
    expect(root.textContent).toBe('1 Back likes: 1 balance: 100');
  });

  it('follows a list that grows, shrinks and changes its order', async () => {
    const { client, active, write, like } = createServer();
    const members = (...ids: string[]) => ({ users: ids.map((id) => createUser(id)) });
    await write(GetUserCards, { id: 'group' }, members('1', '2'));

    const { root } = openPage(client, () => {
      const query = createQuery(GetUserCards, () => ({ id: 'group' }));
      const cards = createFragment(UserCard, () => query.data.users);
      return (
        <For each={query.data.users}>
          {(user, index) => <p>{`${user.id}: ${cards.data[index()]?.name} ${cards.data[index()]?.likes},`}</p>}
        </For>
      );
    });
    expect(root.textContent).toBe('1: Name of 1 1,2: Name of 2 1,');

    await write(GetUserCards, { id: 'group' }, members('1', '2', '3'));
    expect(root.textContent).toBe('1: Name of 1 1,2: Name of 2 1,3: Name of 3 1,');

    await write(GetUserCards, { id: 'group' }, members('3', '1'));
    expect(root.textContent).toBe('3: Name of 3 1,1: Name of 1 1,');

    await like('1', 9);
    expect(root.textContent).toBe('3: Name of 3 1,1: Name of 1 9,');

    await write(GetUserCards, { id: 'group' }, members());
    expect(root.textContent).toBe('');
    expect(active.size).toBeLessThanOrEqual(1);

    await write(GetUserCards, { id: 'group' }, members('2'));
    expect(root.textContent).toBe('2: Name of 2 1,');
  });
});

describe('createFragment with a real cache', () => {
  it('throws on every read when data is missing', async () => {
    const { client, write } = createServer();
    await write(GetUserCard, { id: '1' }, { user: createUser('1') });

    const [ref, setRef] = createSignal(createCardRef('missing'));
    const { result, dispose } = renderPrimitive(() => createFragment(UserCard, ref), client);

    expect(() => result.current.data).toThrow('Fragment data not found');
    expect(() => result.current.data).toThrow('Fragment data not found');
    expect(() => result.current.metadata).toThrow('Fragment data not found');
    expect(isPending(() => ref())).toBe(false);

    setRef(createCardRef('1'));
    flush();
    expect(result.current.data.name).toBe('Name of 1');

    setRef(createCardRef('missing'));
    flush();
    expect(() => result.current.data).toThrow('Fragment data not found');
    expect(() => result.current.data).toThrow('Fragment data not found');
    dispose();
  });

  it('throws when one element of a list is missing', async () => {
    const { client, write, like } = createServer();
    await write(GetUserCard, { id: '1' }, { user: createUser('1') });

    const [refs, setRefs] = createSignal([createCardRef('1'), createCardRef('missing')]);
    const { result, dispose } = renderPrimitive(() => createFragment(UserCard, refs), client);

    expect(() => result.current.data).toThrow('Fragment data not found');
    expect(() => result.current.data).toThrow('Fragment data not found');

    // An update to the element that is there does not make the list complete.
    await like('1', 2);
    expect(() => result.current.data).toThrow('Fragment data not found');

    setRefs([createCardRef('1')]);
    flush();
    expect(result.current.data.map(({ likes }) => likes)).toEqual([2]);
    dispose();
  });

  it('sends missing data to the error boundary and leaves it with a ref that has data', async () => {
    const { client, write } = createServer();
    await write(GetUserCard, { id: '1' }, { user: createUser('1') });

    const [ref, setRef] = createSignal(createCardRef('missing'));
    const page = openPage(client, () => <Card user={ref()} />);
    expect(page.root.textContent).toBe('failed');
    expect(page.error).toMatchObject({ message: 'Fragment data not found' });
    // Otherwise, Solid would replace it with a generic one on the server in production.
    expect(isSafeError(page.error)).toBe(true);
    expect(page.fallbacks).toBe(0);

    setRef(createCardRef('1'));
    flush();
    expect(page.root.textContent).toBe('Name of 1 likes: 1 balance: 100');
  });

  it.each([
    ['a single ref', false],
    ['a list', true],
  ])('reads the cache again when the error boundary is reset: %s', async (_name, isList) => {
    const { client, active, write, like } = createServer();
    await write(GetUserCard, { id: '1' }, { user: createUser('1') });

    const Cards = () => {
      const cards = createFragment(UserCard, () => [createCardRef('1'), createCardRef('2')]);
      return <p>{cards.data.map((card) => showCard(card)).join(', ')}</p>;
    };
    const page = openPage(client, () => (isList ? <Cards /> : <Card user={createCardRef('2')} />));
    expect(page.root.textContent).toBe('failed');

    page.reset();
    await tick();
    expect(page.root.textContent).toBe('failed');
    expect(page.error).toMatchObject({ message: 'Fragment data not found' });
    expect(active.size).toBe(0);

    await write(GetUserCard, { id: '2' }, { user: createUser('2') });
    expect(page.root.textContent).toBe('failed');

    page.reset();
    await tick();
    const others = isList ? 'Name of 1 likes: 1 balance: 100, ' : '';
    expect(page.root.textContent).toBe(`${others}Name of 2 likes: 1 balance: 100`);
    expect(page.fallbacks).toBe(0);

    await like('2', 5);
    expect(page.root.textContent).toBe(`${others}Name of 2 likes: 5 balance: 100`);
    expect(active.size).toBe(1);

    page.dispose();
    await tick();
    expect(active.size).toBe(0);
  });

  it('does not throw when nothing reads a fragment without data', async () => {
    const { client } = createServer();
    const [ref, setRef] = createSignal(createCardRef('missing'));
    const page = openPage(client, () => {
      createFragment(UserCard, ref);
      createFragment(UserCard, () => [ref()]);
      return <p>unread</p>;
    });
    expect(page.root.textContent).toBe('unread');

    setRef(createCardRef('also missing'));
    await tick();
    expect(page.root.textContent).toBe('unread');
  });

  it('keeps the data on the screen when the entity is invalidated, and marks it as stale', async () => {
    const { client, write } = createServer();
    await write(GetUserCard, { id: '1' }, { user: createUser('1') });

    const page = openPage(client, () => {
      const card = createFragment(UserCard, () => createCardRef('1'));
      const cards = createFragment(UserCard, () => [createCardRef('1')]);
      const isStale = () => [card, cards].map(({ metadata }) => metadata?.cache?.stale ?? false).join(', ');
      return <p>{`${showCard(card.data)}, ${cards.data.map((data) => showCard(data)).join(', ')} (${isStale()})`}</p>;
    });
    const shown = 'Name of 1 likes: 1 balance: 100, Name of 1 likes: 1 balance: 100';
    expect(page.root.textContent).toBe(`${shown} (false, false)`);

    client.extension('cache').invalidate({ __typename: 'User', id: '1' });
    await tick();
    expect(page.root.textContent).toBe(`${shown} (true, true)`);

    await write(GetUserCard, { id: '1' }, { user: createUser('1') });
    expect(page.root.textContent).toContain(shown);
  });

  it('updates only the readers of the patched field', async () => {
    const { client, write, like } = createServer();
    await write(GetUserCards, { id: 'group' }, { users: [createUser('1'), createUser('2')] });

    const refs = [createCardRef('1'), createCardRef('2')];
    const runs: string[] = [];
    const { dispose } = renderPrimitive(() => {
      const cards = createFragment(UserCard, () => refs);
      for (const index of [0, 1]) {
        for (const field of ['name', 'likes'] as const) {
          createEffect(
            () => cards.data[index]![field],
            (value) => void runs.push(`${index} ${field} ${value}`),
          );
        }
      }
    }, client);
    flush();
    expect(runs.splice(0)).toEqual(['0 name Name of 1', '0 likes 1', '1 name Name of 2', '1 likes 1']);

    await like('2', 5);
    expect(runs).toEqual(['1 likes 5']);
    dispose();
  });

  it('hands out class scalars as they are, so that their private fields work', async () => {
    const { client, write } = createServer();
    await write(GetUserCard, { id: '1' }, { user: createUser('1') });

    const { result, dispose } = renderPrimitive(
      () => ({
        card: createFragment(UserCard, () => createCardRef('1')),
        cards: createFragment(UserCard, () => [createCardRef('1')]),
      }),
      client,
    );
    const readBalances = () => [result.current.card.data.balance, result.current.cards.data[0]!.balance];
    expect(readBalances().map((balance) => balance instanceof Money && balance.format())).toEqual(['100', '100']);

    await write(GetUserCard, { id: '1' }, { user: { ...createUser('1'), balance: 200 } });
    expect(readBalances().map((balance) => balance instanceof Money && balance.format())).toEqual(['200', '200']);
    dispose();
  });

  it('matches the elements of a list by type and id', async () => {
    const { client, write } = createServer();
    const credits = [
      { __typename: 'Cast' as const, id: '1', name: 'Actor' },
      { __typename: 'Crew' as const, id: '1', name: 'Director' },
    ];
    await write(GetCredits, { id: 'movie' }, { credits });

    const CreditCard: Artifact<'fragment', 'CreditCard', (typeof credits)[number]> = {
      kind: 'fragment',
      name: 'CreditCard',
      body: 'fragment CreditCard on Credit { __typename id name }',
      selections: ['__typename', 'id', 'name'].map((name) => ({ kind: 'Field', name, type: 'String' })),
    };
    const [keys, setKeys] = createSignal(['Cast:1', 'Crew:1']);
    const { result, dispose } = renderPrimitive(
      () =>
        createFragment(
          CreditCard,
          () => keys().map((key) => ({ [FragmentRefKey]: key })) as unknown as FragmentRefs<'CreditCard'>[],
        ),
      client,
    );
    const [actor, director] = result.current.data;

    setKeys(['Crew:1', 'Cast:1']);
    flush();
    expect(result.current.data[0]).toBe(director);
    expect(result.current.data[1]).toBe(actor);

    setKeys(['Crew:1']);
    flush();
    setKeys(['Cast:1']);
    flush();
    expect(result.current.data).toEqual([credits[0]]);
    expect(result.current.data[0]).not.toBe(director);
    dispose();
  });

  it('stops listening to the cache when the ref changes and when the component is gone', async () => {
    const { client, active, write } = createServer();
    await write(GetUserCards, { id: 'group' }, { users: [createUser('1'), createUser('2')] });

    const [ref, setRef] = createSignal<FragmentRefs<'UserCard'> | null>(createCardRef('1'));
    const { dispose } = renderPrimitive(() => createFragment(UserCard, ref), client);
    flush();
    const [first] = active;
    expect(active.size).toBe(1);

    setRef(createCardRef('2'));
    flush();
    expect(active.size).toBe(1);
    expect(active).not.toContain(first);

    setRef(null);
    flush();
    expect(active.size).toBe(0);

    setRef(createCardRef('1'));
    flush();
    expect(active.size).toBe(1);

    dispose();
    await tick();
    expect(active.size).toBe(0);
  });

  it('does not run again when something else that the ref or the options read changes', async () => {
    const { client, active, write } = createServer();
    await write(GetUserCard, { id: '1' }, { user: createUser('1') });

    const [version, setVersion] = createSignal(1);
    // The storage key is read reactively, as from a store.
    const ref = {
      get [FragmentRefKey]() {
        return `User:${version() > 0 ? 1 : 2}`;
      },
    } as unknown as FragmentRefs<'UserCard'>;
    const { dispose } = renderPrimitive(
      () =>
        createFragment(
          UserCard,
          () => (version() > 0 ? ref : null),
          () => ({ metadata: { version: version() } }) as object,
        ),
      client,
    );
    flush();
    const before = [...active];
    expect(before).toHaveLength(1);

    setVersion(2);
    flush();
    expect([...active]).toEqual(before);
    dispose();
  });

  it('is null when the fragment itself is emptied by @required(CASCADE)', async () => {
    const { client, write } = createServer();
    const NamedCard: Artifact<'fragment', 'NamedCard', { name: string }> = {
      kind: 'fragment',
      name: 'NamedCard',
      body: 'fragment NamedCard on User { name @required(action: CASCADE) }',
      selections: [
        {
          kind: 'Field',
          name: 'name',
          type: 'String',
          nullable: true,
          directives: [{ name: 'required', args: { action: 'CASCADE' } }],
        },
      ],
    };
    await write(GetUserCard, { id: '1' }, { user: { ...createUser('1'), name: null } });

    const ref = { [FragmentRefKey]: 'User:1' } as unknown as FragmentRefs<'NamedCard'>;
    const { result, dispose } = renderPrimitive(() => createFragment(NamedCard, () => ref), client);
    expect(result.current.data).toBeNull();

    await write(GetUserCard, { id: '1' }, { user: createUser('1') });
    expect(result.current.data).toEqual({ name: 'Name of 1' });
    dispose();
  });

  describe('with @required(THROW)', () => {
    const refs = (...ids: string[]) => ids.map((id) => createCardRef(id) as unknown as FragmentRefs<'RequiredCard'>);
    const noName = { name: null as unknown as string };
    const showName = (data: DataOf<typeof RequiredCard>) => `${data.name} likes: ${data.likes}`;

    const views = {
      'a single ref': () => {
        const card = createFragment(RequiredCard, () => refs('1')[0]!);
        return <p>{showName(card.data)}</p>;
      },
      'a list': () => {
        const cards = createFragment(RequiredCard, () => refs('2', '1'));
        return <p>{cards.data.map((card) => showName(card)).join(', ')}</p>;
      },
    };
    const shown = { 'a single ref': '', 'a list': 'Name of 2 likes: 1, ' };

    const createUsers = async () => {
      const server = createServer();
      const writeUser = (id: string, fields?: Parameters<typeof createUser>[1]) =>
        server.write(GetUserCard, { id }, { user: createUser(id, fields) });
      await writeUser('2');
      return { ...server, writeUser };
    };

    const expectViolation = (error: unknown) => {
      expect(isAggregatedError(error)).toBe(true);
      expect((error as AggregatedError).errors.map((item) => isExchangeError(item, 'required'))).toEqual([true]);
      expect((error as AggregatedError).errors[0]!.message).toContain("name' is null");
      // Otherwise, Solid would replace it with a generic one on the server in production.
      expect(isSafeError(error)).toBe(true);
    };

    it.each(['a single ref', 'a list'] as const)('fails on creation until an update repairs it: %s', async (view) => {
      const { client, active, like, writeUser } = await createUsers();
      await writeUser('1', noName);

      const page = openPage(client, views[view]);
      expect(page.root.textContent).toBe('failed');
      expect(page.fallbacks).toBe(0);
      expectViolation(page.error);
      expect(active.size).toBe(1);

      await like('1', 2);
      expect(page.root.textContent).toBe('failed');

      await writeUser('1', { name: 'Repaired', likes: 3 });
      expect(page.root.textContent).toBe(`${shown[view]}Repaired likes: 3`);

      await like('1', 4);
      expect(page.root.textContent).toBe(`${shown[view]}Repaired likes: 4`);
      expect(active.size).toBe(1);

      page.dispose();
      expect(active.size).toBe(0);
    });

    it.each(['a single ref', 'a list'] as const)('fails when an update takes the field away: %s', async (view) => {
      const { client, active, writeUser } = await createUsers();
      await writeUser('1');

      const page = openPage(client, views[view]);
      expect(page.root.textContent).toBe(`${shown[view]}Name of 1 likes: 1`);

      await writeUser('1', noName);
      expect(page.root.textContent).toBe('failed');
      expectViolation(page.error);
      expect(active.size).toBe(1);

      await writeUser('1', { name: 'Repaired', likes: 3 });
      expect(page.root.textContent).toBe(`${shown[view]}Repaired likes: 3`);
      expect(page.fallbacks).toBe(0);
    });

    it('keeps the metadata readable and up to date', async () => {
      const { client, writeUser } = await createUsers();
      await writeUser('1', noName);
      const { result, dispose } = renderPrimitive(() => createFragment(RequiredCard, () => refs('1')[0]!), client);
      cleanups.push(dispose);
      expect(() => result.current.data).toThrow('1 error(s) occurred');
      expect(result.current.metadata?.cache?.stale).toBeUndefined();

      client.extension('cache').invalidate({ __typename: 'User', id: '1' });
      await tick();
      expect(() => result.current.data).toThrow('1 error(s) occurred');
      expect(result.current.metadata?.cache?.stale).toBe(true);
    });

    it.each(['a single ref', 'a list'] as const)('fails again when it is reset without a repair: %s', async (view) => {
      const { client, active, writeUser } = await createUsers();
      await writeUser('1', noName);
      const page = openPage(client, views[view]);

      page.reset();
      await tick();
      expect(page.root.textContent).toBe('failed');
      expectViolation(page.error);
      expect(active.size).toBe(1);

      await writeUser('1');
      page.reset();
      await tick();
      expect(page.root.textContent).toBe(`${shown[view]}Name of 1 likes: 1`);
      expect(active.size).toBe(1);
    });

    it('does not throw when nothing reads the data', async () => {
      const { client, writeUser } = await createUsers();
      await writeUser('1', noName);

      const page = openPage(client, () => {
        createFragment(RequiredCard, () => refs('1')[0]!);
        return <p>page</p>;
      });
      await tick();
      expect(page.root.textContent).toBe('page');
    });
  });

  describe.each([
    ['<Loading> within <Errored>', false],
    ['<Errored> within <Loading>', true],
  ])('with a ref that loads again, %s', (_order, isLoadingOutside) => {
    type RequiredRef = FragmentRefs<'RequiredCard'>;
    const createRef = (id: string) => createCardRef(id) as unknown as RequiredRef;
    const noName = { name: null as unknown as string };

    /** Shows user 1, whose ref comes from an async memo. A list has user 2 in front. */
    const openLoading = async (isList: boolean, user?: ReturnType<typeof createUser>) => {
      const server = createServer();
      const writeUser = (id: string, fields?: Parameters<typeof createUser>[1]) =>
        server.write(GetUserCard, { id }, { user: createUser(id, fields) });
      await writeUser('2');
      await writeUser('3');
      if (user) await server.write(GetUserCard, { id: '1' }, { user });

      const [target, setTarget] = createSignal({ id: '1' });
      let metadata: Accessor<OperationResult['metadata']> | undefined;
      const page = openPage(
        server.client,
        () => {
          const id = createMemo(() => Promise.resolve(target().id));
          if (isList) {
            const cards = createFragment(RequiredCard, () => [createRef('2'), createRef(id())]);
            metadata = () => cards.metadata;
            return <p>{cards.data.map((card) => card.name).join(', ')}</p>;
          }
          const card = createFragment(RequiredCard, () => createRef(id()));
          metadata = () => card.metadata;
          return <p>{card.data.name}</p>;
        },
        isLoadingOutside,
      );
      await tick();

      const load = async (id: string) => {
        setTarget({ id });
        await tick();
        await tick();
      };
      const show = (name: string) => (isList ? `Name of 2, ${name}` : name);
      return { ...server, page, writeUser, load, show, readMetadata: () => metadata!() };
    };

    const kinds = [
      ['a single ref', false],
      ['a list', true],
    ] as const;

    it.each(kinds)('keeps the error of missing data until it is reset: %s', async (_name, isList) => {
      const { page, active, writeUser, load, show, readMetadata } = await openLoading(isList);
      expect(page.root.textContent).toBe('failed');

      for (let round = 0; round < 2; round += 1) {
        await load('1');
        expect(page.root.textContent).toBe('failed');
        expect(page.error).toMatchObject({ message: 'Fragment data not found' });
        expect(readMetadata).toThrow('Fragment data not found');

        page.reset();
        await tick();
        expect(page.root.textContent).toBe('failed');
        expect(active.size).toBe(0);
      }

      await writeUser('1');
      await load('1');
      expect(page.root.textContent).toBe('failed');

      page.reset();
      await tick();
      expect(page.root.textContent).toBe(show('Name of 1'));
      expect(active.size).toBe(1);

      await writeUser('1', { name: 'Newer' });
      expect(page.root.textContent).toBe(show('Newer'));
    });

    it.each(kinds)('keeps a violation of @required on creation until it is repaired: %s', async (_name, isList) => {
      const { page, active, writeUser, load, show } = await openLoading(isList, createUser('1', noName));

      for (let round = 0; round < 2; round += 1) {
        await load('1');
        expect(page.root.textContent).toBe('failed');
        expect(isAggregatedError(page.error)).toBe(true);

        page.reset();
        await tick();
        expect(page.root.textContent).toBe('failed');
        expect(active.size).toBe(1);
      }

      await writeUser('1');
      expect(page.root.textContent).toBe(show('Name of 1'));
    });

    it.each(kinds)('keeps a violation of @required after data until it is repaired: %s', async (_name, isList) => {
      const { page, writeUser, load, show, readMetadata } = await openLoading(isList, createUser('1'));
      expect(page.root.textContent).toBe(show('Name of 1'));

      await writeUser('1', noName);
      await load('1');
      expect(page.root.textContent).toBe('failed');
      expect(readMetadata).not.toThrow();

      await writeUser('1', { name: 'Repaired' });
      expect(page.root.textContent).toBe(show('Repaired'));
    });

    it.each([
      ['missing data', undefined],
      ['a violation', createUser('1', noName)],
    ])('leaves the error when the ref turns out different: %s', async (_name, user) => {
      const { page, load } = await openLoading(false, user);
      expect(page.root.textContent).toBe('failed');

      await load('3');
      expect(page.root.textContent).toBe('Name of 3');
    });

    it.each([
      ['a single ref, violated at once', false, true],
      ['a single ref, violated after data', false, false],
      ['a list, violated at once', true, true],
      ['a list, violated after data', true, false],
    ])(
      'keeps a violation when the parent query gets the same entity for other variables: %s',
      async (_name, isList, isAtOnce) => {
        const { client, write, hold } = createServer();
        await write(GetUserCards, { id: 'a' }, { users: [createUser('1', isAtOnce ? noName : {})] });
        const [group, setGroup] = createSignal('a');
        const page = openPage(
          client,
          () => {
            const query = createQuery(GetUserCards, () => ({ id: group() }));
            const refs = () => query.data.users as unknown as RequiredRef[];
            // With `?.`, as a view that fails on its own would hide that the error is lost.
            if (isList) {
              const cards = createFragment(RequiredCard, refs);
              return <p>{cards.data?.map((card) => card.name).join(', ')}</p>;
            }
            const card = createFragment(RequiredCard, () => refs()[0]!);
            return <p>{card.data?.name}</p>;
          },
          isLoadingOutside,
        );

        if (!isAtOnce) {
          expect(page.root.textContent).toBe('Name of 1');
          await write(GetUserCards, { id: 'a' }, { users: [createUser('1', noName)] });
        }
        expect(page.root.textContent).toBe('failed');

        // First in an action, as a load outside of one would hide that the error is lost while the action is open.
        const respond = hold({ users: [createUser('1', noName)] });
        const end = Promise.withResolvers<void>();
        const save = action(function* () {
          setGroup('d');
          yield end.promise;
        });
        const saved = save();
        await tick();
        await respond();
        expect(page.root.textContent).toBe('failed');
        end.resolve();
        await saved;
        await tick();
        expect(page.root.textContent).toBe('failed');

        for (const id of ['b', 'c']) {
          const respond = hold({ users: [createUser('1', noName)] });
          setGroup(id);
          await tick();
          expect(page.root.textContent).toBe('failed');

          await respond();
          expect(page.root.textContent).toBe('failed');
        }
        expect(isAggregatedError(page.error)).toBe(true);

        await write(GetUserCards, { id: 'c' }, { users: [createUser('1', { name: 'Repaired' })] });
        expect(page.root.textContent).toBe('Repaired');
      },
    );
  });

  describe('with a condition directly in <Errored>', () => {
    const noName = { name: null as unknown as string };

    const openCondition = (
      client: Client,
      hasLoading: boolean,
      createRef: () => Accessor<FragmentRefs<'RequiredCard'>>,
    ) => {
      const root = document.createElement('div');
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
        const card = createFragment(RequiredCard, createRef());
        // Not within an element, which would read the data in another way.
        return <Boundary>{card.data.likes > 0 ? <p>{card.data.name}</p> : <p>unpopular</p>}</Boundary>;
      };
      cleanups.push(
        render(
          () => (
            <ClientProvider client={client}>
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

      return { root, reset: () => reset() };
    };

    /** Shows a fragment whose first result, which comes with that of the parent query, violates `@required`. */
    const openViolated = async (hasLoading: boolean) => {
      const server = createServer();
      const [id, setId] = createSignal('1');
      let parent!: Query<typeof GetUserCard>;
      const respond = server.hold({ user: createUser('1', noName) });
      const page = openCondition(server.client, hasLoading, () => {
        parent = createQuery(GetUserCard, () => ({ id: id() }));
        return () => parent.data.user as unknown as FragmentRefs<'RequiredCard'>;
      });
      await respond();
      expect(page.root.textContent).toBe('failed');

      const refetch = async () => {
        const respondAgain = server.hold({ user: createUser('1') });
        const refetched = parent.refetch();
        await tick();
        await respondAgain();
        await refetched;
      };

      return { ...page, server, setId, refetch };
    };

    describe.each([false, true])('within <Loading>: %s', (hasLoading) => {
      it('leaves a violation with a refetch of the parent query', async () => {
        const { root, refetch } = await openViolated(hasLoading);

        await refetch();
        expect(root.textContent).toBe('Name of 1');
      });

      it('leaves a violation with new variables of the parent query', async () => {
        const { root, server, setId } = await openViolated(hasLoading);

        const respond = server.hold({ user: createUser('2') });
        setId('2');
        await tick();
        await respond();
        expect(root.textContent).toBe('Name of 2');
      });

      it('leaves a violation with a refetch after a reset', async () => {
        const { root, refetch, reset } = await openViolated(hasLoading);

        reset();
        await tick();
        expect(root.textContent).toBe('failed');

        await refetch();
        expect(root.textContent).toBe('Name of 1');
      });

      it('leaves missing data with a reset once the data is there', async () => {
        const server = createServer();
        const { root, reset } = openCondition(server.client, hasLoading, () =>
          createMemo(() => Promise.resolve(createCardRef('1') as unknown as FragmentRefs<'RequiredCard'>)),
        );
        await tick();
        expect(root.textContent).toBe('failed');

        await server.write(GetUserCard, { id: '1' }, { user: createUser('1') });
        reset();
        await tick();
        expect(root.textContent).toBe('Name of 1');
      });
    });
  });

  it('passes the options on', () => {
    const { client, executeFragment } = withFragmentMock();
    mockByIdentity(executeFragment);
    const ref = createIdentityRef('Entity:a');
    const metadata = { dedup: { skip: true } };

    const { dispose } = renderPrimitive(
      () =>
        createFragment(
          mockFragment,
          () => ref,
          () => ({ metadata }),
        ),
      client,
    );
    expect(executeFragment.mock.calls).toEqual([
      [mockFragment, ref, { metadata }],
      [mockFragment, ref, { metadata }],
    ]);
    dispose();
  });

  it('follows an object without a key through its parent, and leaves the data of the parent as it is', async () => {
    // Without a cache, the ref is the data itself.
    let user = createUser('1');
    const { client } = createTestClient({
      exchanges: (http) => [http],
      resolve: (operation) => ({ operation, data: { user } }),
    });

    let refetch = () => Promise.resolve();
    let parent: { name?: string; balance?: Money } = {};
    const { root } = openPage(client, () => {
      const query = createQuery(GetUserCard, () => ({ id: '1' }));
      const card = createFragment(UserCard, () => query.data.user);
      refetch = query.refetch;

      createEffect(
        () => {
          const { name, balance } = query.data.user as typeof parent;
          return { name, balance };
        },
        (data) => {
          parent = data;
        },
      );

      return <p>{card.data && showCard(card.data)}</p>;
    });
    expect(root.textContent).toBe('Name of 1 likes: 1 balance: 100');

    user = createUser('1', { name: 'Newer' });
    await refetch();
    flush();
    expect(root.textContent).toBe('Newer likes: 1 balance: 100');

    user = { ...createUser('1', { likes: 2 }), balance: 200 };
    await refetch();
    flush();
    expect(root.textContent).toBe('Name of 1 likes: 2 balance: 200');
    expect(parent.name).toBe('Name of 1');
    expect(parent.balance!.format()).toBe('200');
  });
});
