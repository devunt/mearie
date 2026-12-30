import { afterEach, describe, expect, expectTypeOf, it, vi as vitest, type Mock } from 'vitest';
import { Errored, Loading, createEffect, createMemo, createSignal, createStore, flush, isPending } from 'solid-js';
import { render, type JSX } from '@solidjs/web';
import type { Artifact, Client, DataOf, Exchange, OperationResult, SubscriptionClient } from '@mearie/core';
import {
  AggregatedError,
  ExchangeError,
  GraphQLError,
  cacheExchange,
  dedupExchange,
  isExchangeError,
  stringify,
  subscriptionExchange,
} from '@mearie/core';
import { fromValue } from '@mearie/core/stream';
import { ClientProvider } from './client-provider.ts';
import { createQuery } from './create-query.ts';
import { createSubscription, type CreateSubscriptionOptions, type Subscription } from './create-subscription.ts';
import { answerUser } from './ssr-fixtures.tsx';
import { GetUser, GetUserCards, Money, UserChanged } from './test-schema.ts';
import {
  createMockClient,
  createTestClient,
  makeResult,
  mockSubscription,
  renderPrimitive,
  tick,
} from './test-utils.tsx';

type MockSubscriptionWithVars = Artifact<'subscription', string, unknown, { ch: string }>;
type UserEvent = DataOf<typeof UserChanged>;

let cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

/** A client whose subscriptions emit these results at once when they are subscribed to. */
const createSyncClient = (results: OperationResult[]) => {
  const executeSubscription = vitest.fn(() => (sink: { next: (result: OperationResult) => void }) => {
    for (const result of results) sink.next(result);
    return { unsubscribe: () => {} };
  });

  return { client: { executeSubscription, maybeExtension: () => {} } as unknown as Client, executeSubscription };
};

type Sink = Parameters<SubscriptionClient['subscribe']>[1];

/** A real client whose subscriptions get their events, and whose queries get their answers, from the test. */
const createServer = (caches: () => Exchange[] = () => [cacheExchange()]) => {
  /** What was opened and closed, in order. */
  const log: string[] = [];
  /** The variables of each subscription, as JSON. */
  const opened: string[] = [];
  const sinks = new Map<string, Sink>();
  const waiting: (() => void)[] = [];

  const transport: SubscriptionClient = {
    subscribe: ({ variables }, sink) => {
      const id = variables!.id as string;
      log.push(`open ${id}`);
      opened.push(JSON.stringify(variables));
      sinks.set(id, sink);
      return () => {
        log.push(`close ${id}`);
        sinks.delete(id);
      };
    },
  };

  const { client } = createTestClient({
    exchanges: (http): Exchange[] => [...caches(), subscriptionExchange({ client: transport }), http],
    resolve: (operation) =>
      new Promise((resolve) => {
        waiting.push(() => {
          resolve(answerUser(operation));
        });
      }),
  });

  const send = async (id: string, response: { data?: unknown; errors?: { message: string }[] }) => {
    sinks.get(id)!.next(response);
    await tick();
  };

  return {
    client,
    log,
    opened,
    emit: (id: string, name: string) =>
      send(id, { data: { userChanged: { __typename: 'User', id, name, likes: 1, balance: 100 } } }),
    fail: (id: string) => send(id, { errors: [{ message: 'Boom' }] }),
    /** Ends the stream of a subscription. */
    complete: (id: string) => sinks.get(id)!.complete(),
    /** Answers the query that has waited longest. */
    respond: async () => {
      waiting.shift()!();
      await tick();
    },
    /** Answers every query, and those that start only after that. */
    settle: async () => {
      // `dedupExchange` holds a request back for a turn of the event loop.
      for (let i = 0; i < 4; i += 1) {
        await tick();
        while (waiting.length > 0) waiting.shift()!();
      }
      await tick();
    },
  };
};

type Page = { root: HTMLElement; fallbacks: number; error: unknown; reset: () => void };

/** Renders a component between `<Errored>` and `<Loading>`. */
const openPage = async (client: Client, View: () => JSX.Element): Promise<Page> => {
  const page: Page = { root: document.createElement('div'), fallbacks: 0, error: undefined, reset: () => {} };

  const Fallback = () => {
    page.fallbacks += 1;
    return 'loading';
  };

  cleanups.push(
    render(
      () => (
        <ClientProvider client={client}>
          <Errored
            fallback={(error, reset) => {
              page.error = error();
              page.reset = reset;
              return `failed: ${(page.error as Error).message}`;
            }}
          >
            <Loading fallback={<Fallback />}>
              <View />
            </Loading>
          </Errored>
        </ClientProvider>
      ),
      page.root,
    ),
  );
  await tick();

  return page;
};

const nameOf = (subscription: Subscription<typeof UserChanged>): string =>
  subscription.data?.userChanged.name ?? 'nothing yet';

/** Shows the last event of a room. The room, and whether to skip, can be changed. */
const openRoom = async (
  server: ReturnType<typeof createServer>,
  options?: CreateSubscriptionOptions<typeof UserChanged>,
) => {
  const [id, setId] = createSignal('a');
  const [skip, setSkip] = createSignal(false);

  const page = await openPage(server.client, () => {
    const subscription = createSubscription(
      UserChanged,
      () => ({ id: id() }),
      () => ({ ...options, skip: skip() }),
    );
    return <>{`${id()}: ${nameOf(subscription)}`}</>;
  });

  return { page, setId, setSkip };
};

describe('createSubscription', () => {
  it('is undefined before the first event and never shows a fallback', async () => {
    const server = createServer();
    const { page } = await openRoom(server);
    expect(page.root.textContent).toBe('a: nothing yet');

    await server.emit('a', 'First');
    expect(page.root.textContent).toBe('a: First');
    expect(page.fallbacks).toBe(0);
  });

  it('should handle multiple emissions', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createSubscription(mockSubscription), client);
    await tick();

    subjects.subscription.next(makeResult({ count: 1 }));
    await tick();
    expect(result.current.data).toEqual({ count: 1 });

    subjects.subscription.next(makeResult({ count: 2 }));
    await tick();
    expect(result.current.data).toEqual({ count: 2 });

    subjects.subscription.next(makeResult({ count: 3 }));
    await tick();
    expect(result.current.data).toEqual({ count: 3 });
    dispose();
  });

  it('should call onData callback', async () => {
    const onData = vitest.fn();
    const { client, subjects } = createMockClient();
    const { dispose } = renderPrimitive(
      () => createSubscription(mockSubscription, undefined, () => ({ onData })),
      client,
    );
    await tick();

    subjects.subscription.next(makeResult({ id: '1' }));

    expect(onData).toHaveBeenCalledWith({ id: '1' });
    dispose();
  });

  it('should call onError callback', async () => {
    const onError = vitest.fn();
    const { client, subjects } = createMockClient();
    const { dispose } = renderPrimitive(
      () => createSubscription(mockSubscription, undefined, () => ({ onError })),
      client,
    );
    await tick();

    subjects.subscription.next(makeResult(undefined, { errors: [{ message: 'Error' }] }));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(AggregatedError));

    // Nothing reads the data, so nothing may report the error either.
    await tick();
    dispose();
  });

  it('should not execute when skip is true', async () => {
    const { client } = createMockClient();
    const { result, dispose } = renderPrimitive(
      () => createSubscription(mockSubscription, undefined, () => ({ skip: true })),
      client,
    );
    await tick();

    expect(result.current.data).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeSubscription).not.toHaveBeenCalled();
    dispose();
  });

  it('should unsubscribe on unmount', async () => {
    const onData = vitest.fn();
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(
      () => createSubscription(mockSubscription, undefined, () => ({ onData })),
      client,
    );
    await tick();

    subjects.subscription.next(makeResult({ id: '1' }));
    await tick();

    dispose();

    subjects.subscription.next(makeResult({ id: '2' }));
    await tick();

    expect(result.current.data).toEqual({ id: '1' });
    expect(onData).toHaveBeenCalledTimes(1);
  });

  it('should expose metadata', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createSubscription(mockSubscription), client);
    await tick();

    const testMetadata = { source: 'ws' };
    subjects.subscription.next(makeResult({ id: '1' }, { metadata: testMetadata }));
    await tick();

    expect(result.current.metadata).toEqual(testMetadata);
    dispose();
  });

  it('gives class scalars as they are, and events write to the cache', async () => {
    const server = createServer();
    const events: UserEvent[] = [];
    let subscription!: Subscription<typeof UserChanged>;

    const page = await openPage(server.client, () => {
      const query = createQuery(GetUser, () => ({ id: 'a' }));
      subscription = createSubscription(
        UserChanged,
        () => ({ id: 'a' }),
        () => ({ onData: (data) => void events.push(data) }),
      );
      return <>{`${query.data.user?.name}, ${subscription.data?.userChanged.balance.format()}`}</>;
    });
    await server.respond();
    expect(page.root.textContent).toBe('Name of a, undefined');

    await server.emit('a', 'Renamed');

    expect(page.root.textContent).toBe('Renamed, 100');
    expect(subscription.data?.userChanged.balance).toBeInstanceOf(Money);
    expect(subscription.data).toBe(events[0]);
    expectTypeOf(subscription).toEqualTypeOf<{
      readonly data: UserEvent | undefined;
      readonly metadata: OperationResult['metadata'];
    }>();
  });
});

describe('createSubscription data ownership', () => {
  it('resets data atomically when variables change and waits for the first event of the new key', async () => {
    const { client, subjects } = createMockClient();
    const [ch, setCh] = createSignal('a');
    const { result, dispose } = renderPrimitive(
      () => createSubscription(mockSubscription as MockSubscriptionWithVars, () => ({ ch: ch() })),
      client,
    );
    await tick();

    subjects.subscription.next(makeResult({ ch: 'a', seq: 1 }));
    await tick();
    expect(result.current.data).toEqual({ ch: 'a', seq: 1 });

    setCh('b');
    flush();

    expect(result.current.data).toBeUndefined();
    await tick();
    expect(result.current.data).toBeUndefined();

    subjects.subscription.next(makeResult({ ch: 'b', seq: 1 }));
    await tick();

    expect(result.current.data).toEqual({ ch: 'b', seq: 1 });
    dispose();
  });

  it('switches variables immediately without waiting for an event', async () => {
    const server = createServer();
    const { page, setId } = await openRoom(server);
    await server.emit('a', 'First');
    expect(page.root.textContent).toBe('a: First');

    setId('b');
    flush();
    expect(page.root.textContent).toBe('b: nothing yet');

    await tick();
    expect(page.root.textContent).toBe('b: nothing yet');
    expect(server.log).toEqual(['open a', 'close a', 'open b']);
    expect(page.fallbacks).toBe(0);
  });

  it('applies skip immediately while waiting for the first event', async () => {
    const server = createServer();
    const { page, setSkip } = await openRoom(server);
    const [isOpen, setOpen] = createSignal(true);
    const effects: boolean[] = [];
    cleanups.push(
      render(() => {
        createEffect(isOpen, (value) => {
          effects.push(value);
        });
        return null;
      }, document.createElement('div')),
    );
    flush();

    setSkip(true);
    setOpen(false);
    flush();

    expect(server.log).toEqual(['open a', 'close a']);
    expect(effects).toEqual([true, false]);
    expect(page.root.textContent).toBe('a: nothing yet');
    expect(page.fallbacks).toBe(0);
  });

  it('keeps the last event while skipped, and releases it when the variables change', async () => {
    const server = createServer();
    const { page, setId, setSkip } = await openRoom(server);
    await server.emit('a', 'First');

    setSkip(true);
    flush();
    expect(page.root.textContent).toBe('a: First');

    setSkip(false);
    await tick();
    expect(page.root.textContent).toBe('a: First');
    expect(server.log).toEqual(['open a', 'close a', 'open a']);
    await server.fail('a');
    expect(page.root.textContent).toBe('a: First');

    setSkip(true);
    setId('b');
    await tick();
    expect(page.root.textContent).toBe('b: nothing yet');
    expect(server.log).toEqual(['open a', 'close a', 'open a', 'close a']);
  });

  it('keeps an event whose callback turns skip on', async () => {
    const server = createServer();
    let setSkip: (skip: boolean) => void = () => {};
    const room = await openRoom(server, { onData: () => setSkip(true) });
    setSkip = room.setSkip;

    await server.emit('a', 'Only');

    expect(room.page.root.textContent).toBe('a: Only');
    expect(server.log).toEqual(['open a', 'close a']);
  });

  it('gives the last event back when the variables return before another one arrived', async () => {
    const server = createServer();
    const { page, setId } = await openRoom(server);
    await server.emit('a', 'First');

    setId('b');
    await tick();
    expect(page.root.textContent).toBe('b: nothing yet');

    setId('a');
    await tick();
    expect(page.root.textContent).toBe('a: First');
    expect(server.log).toEqual(['open a', 'close a', 'open b', 'close b', 'open a']);
  });
});

describe('createSubscription lifecycle', () => {
  it('stays subscribed when neither the key nor skip changes', async () => {
    const { client, subjects } = createMockClient();
    const [ids, setIds] = createSignal(['1']);
    const [prefix, setPrefix] = createSignal('first');
    const events: string[] = [];
    const { dispose } = renderPrimitive(
      () =>
        createSubscription(
          mockSubscription as Artifact as Artifact<'subscription', string, unknown, { ids: string[] }>,
          () => ({ ids: ids() }),
          () => {
            const current = prefix();
            return { onData: () => void events.push(current), onError: () => void events.push(`${current} error`) };
          },
        ),
      client,
    );
    await tick();
    subjects.subscription.next(makeResult({ seq: 1 }));

    setIds(['1']);
    setPrefix('second');
    await tick();
    subjects.subscription.next(makeResult({ seq: 2 }));
    subjects.subscription.next(makeResult(undefined, { errors: [{ message: 'Boom' }] }));

    expect(events).toEqual(['first', 'second', 'second error']);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeSubscription).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('passes the variables and the options on', async () => {
    const { client } = createMockClient();
    const options = { metadata: {} };
    const { dispose } = renderPrimitive(
      () =>
        createSubscription(
          mockSubscription as MockSubscriptionWithVars,
          () => ({ ch: 'a' }),
          () => options,
        ),
      client,
    );
    await tick();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeSubscription).toHaveBeenCalledWith(mockSubscription, { ch: 'a' }, options);
    dispose();
  });

  it.each(['replaced', 'skipped', 'unmounted'])(
    'does not start a subscription that is %s before it could start',
    async (change) => {
      const { client, executeSubscription } = createSyncClient([makeResult({ seq: 1 })]);
      const onData = vitest.fn();
      const [ch, setCh] = createSignal('a');
      const [skip, setSkip] = createSignal(false);
      const { dispose } = renderPrimitive(
        () =>
          createSubscription(
            mockSubscription as MockSubscriptionWithVars,
            () => ({ ch: ch() }),
            () => ({ skip: skip(), onData }),
          ),
        client,
      );

      if (change === 'replaced') setCh('b');
      if (change === 'skipped') setSkip(true);
      if (change === 'unmounted') dispose();
      flush();
      await tick();

      const starts = change === 'replaced' ? [[mockSubscription, { ch: 'b' }, expect.anything()]] : [];
      expect(executeSubscription.mock.calls).toEqual(starts);
      expect(onData).toHaveBeenCalledTimes(starts.length);
      dispose();
    },
  );

  it('starts while a query of the same component is loading', async () => {
    const server = createServer();
    const page = await openPage(server.client, () => {
      const subscription = createSubscription(UserChanged, () => ({ id: 'a' }));
      const query = createQuery(GetUser, () => ({ id: 'x' }));
      return <>{`${query.data.user?.name}: ${nameOf(subscription)}`}</>;
    });
    expect(page.root.textContent).toBe('loading');
    expect(server.log).toEqual(['open a']);

    await server.emit('a', 'Early');
    await server.respond();
    expect(page.root.textContent).toBe('Name of x: Early');
  });

  it('starts at once when a query on the page holds the change of the variables back', async () => {
    const server = createServer();
    const events: string[] = [];
    const [id, setId] = createSignal('a');
    let subscription!: Subscription<typeof UserChanged>;
    const page = await openPage(server.client, () => {
      const query = createQuery(GetUser, () => ({ id: id() }));
      subscription = createSubscription(
        UserChanged,
        () => ({ id: id() }),
        () => ({ onData: (data) => void events.push(data.userChanged.name) }),
      );
      return <>{`${id()}, ${query.data.user?.name}: ${nameOf(subscription)}`}</>;
    });
    await server.respond();
    await server.emit('a', 'First');
    expect(page.root.textContent).toBe('a, First: First');

    setId('b');
    await tick();
    expect(page.root.textContent).toBe('a, First: First');
    expect(isPending(() => subscription.data)).toBe(true);
    expect(server.log).toEqual(['open a', 'close a', 'open b']);

    await server.emit('b', 'Second');
    await server.emit('b', 'Third');
    expect(page.root.textContent).toBe('a, First: First');
    expect(events).toEqual(['First', 'Second', 'Third']);

    await server.respond();
    expect(page.root.textContent).toBe('b, Name of b: Third');
    expect(isPending(() => subscription.data)).toBe(false);

    await server.emit('b', 'Fourth');
    expect(page.root.textContent).toBe('b, Fourth: Fourth');
    expect(page.fallbacks).toBe(1);
  });

  it('shows events while a query on the page loads something else', async () => {
    const server = createServer();
    const [id, setId] = createSignal('x');
    const page = await openPage(server.client, () => {
      const query = createQuery(GetUser, () => ({ id: id() }));
      const subscription = createSubscription(UserChanged, () => ({ id: 'a' }));
      return (
        <>
          <p>{query.data.user?.name}</p>
          <p>{nameOf(subscription)}</p>
        </>
      );
    });
    await server.respond();

    setId('y');
    await tick();
    await server.emit('a', 'Meanwhile');

    expect([...page.root.querySelectorAll('p')].map((node) => node.textContent)).toEqual(['Name of x', 'Meanwhile']);
  });

  it('waits for variables that are loading, and keeps the old subscription until they are there', async () => {
    const server = createServer();
    const events: string[] = [];
    const answers: (() => void)[] = [];
    const [id, setId] = createSignal('a');
    const page = await openPage(server.client, () => {
      const loaded = createMemo(() => {
        const current = id();
        return new Promise<string>((resolve) => {
          answers.push(() => {
            resolve(current);
          });
        });
      });
      const subscription = createSubscription(
        UserChanged,
        () => ({ id: loaded() }),
        () => ({ onData: (data) => void events.push(data.userChanged.name) }),
      );
      return <>{`${id()}: ${nameOf(subscription)}`}</>;
    });
    expect(page.root.textContent).toBe('loading');
    expect(server.log).toEqual([]);

    answers.shift()!();
    await tick();
    expect(page.root.textContent).toBe('a: nothing yet');
    await server.emit('a', 'First');

    setId('b');
    await tick();
    expect(server.log).toEqual(['open a']);
    await server.emit('a', 'Late');
    expect(page.root.textContent).toBe('a: First');
    expect(events).toEqual(['First', 'Late']);

    answers.shift()!();
    await tick();
    expect(page.root.textContent).toBe('b: nothing yet');
    expect(server.log).toEqual(['open a', 'close a', 'open b']);
  });
});

describe('createSubscription errors', () => {
  it('sends an error without data to the error boundary', async () => {
    const onError = vitest.fn();
    const server = createServer();
    const { page } = await openRoom(server, { onError });

    await server.fail('a');
    expect(page.root.textContent).toBe('failed: 1 error(s) occurred');
    expect(page.error).toBeInstanceOf(AggregatedError);
    expect(onError.mock.calls).toEqual([[page.error]]);

    // The subscription is still open.
    await server.emit('a', 'Recovered');
    expect(page.root.textContent).toBe('a: Recovered');
    expect(server.log).toEqual(['open a']);
  });

  it.each(['variables', 'skip'])('leaves the error boundary when these change: %s', async (change) => {
    const server = createServer();
    const { page, setId, setSkip } = await openRoom(server);
    await server.fail('a');
    expect(page.root.textContent).toBe('failed: 1 error(s) occurred');

    if (change === 'variables') setId('b');
    else setSkip(true);
    await tick();
    expect(page.root.textContent).toBe(change === 'variables' ? 'b: nothing yet' : 'a: nothing yet');

    // A subscription that starts over does not bring the old error back.
    setId('a');
    setSkip(false);
    await tick();
    expect(page.root.textContent).toBe('a: nothing yet');
  });

  it('keeps the last event when an error follows it', async () => {
    const onError = vitest.fn();
    const server = createServer();
    const { page } = await openRoom(server, { onError });
    await server.emit('a', 'First');

    await server.fail('a');
    expect(page.root.textContent).toBe('a: First');
    expect(onError).toHaveBeenCalledTimes(1);

    await server.emit('a', 'Second');
    expect(page.root.textContent).toBe('a: Second');
  });

  it('fires onError instead of onData when a result carries errors', async () => {
    const onData = vitest.fn();
    const onError = vitest.fn();
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(
      () => createSubscription(mockSubscription, undefined, () => ({ onData, onError })),
      client,
    );
    await tick();

    subjects.subscription.next(makeResult({ id: '1' }, { errors: [{ message: 'Boom' }] }));
    await tick();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onData).not.toHaveBeenCalled();
    expect(() => result.current.data).toThrow('1 error(s) occurred');
    dispose();
  });

  it('sends a @required violation to the error boundary even after an event', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createSubscription(mockSubscription), client);
    await tick();
    subjects.subscription.next(makeResult({ id: '1' }));
    await tick();

    subjects.subscription.next({
      ...makeResult({ id: '2' }),
      errors: [new ExchangeError('Required', { exchangeName: 'required' })],
    });
    await tick();
    expect(() => result.current.data).toThrow('1 error(s) occurred');

    // An error that would leave the screen as it is does not bring the event before the violation back.
    subjects.subscription.next(makeResult(undefined, { errors: [{ message: 'Boom' }] }));
    await tick();
    expect(() => result.current.data).toThrow('1 error(s) occurred');

    subjects.subscription.next(makeResult({ id: '3' }));
    await tick();
    expect(result.current.data).toEqual({ id: '3' });
    dispose();
  });

  it.each(['variables', 'skip'])(
    'does not bring a @required violation back when a subscription starts over: %s',
    async (change) => {
      const { client, subjects } = createMockClient();
      const [ch, setCh] = createSignal('a');
      const [skip, setSkip] = createSignal(false);
      const { result, dispose } = renderPrimitive(
        () =>
          createSubscription(
            mockSubscription as MockSubscriptionWithVars,
            () => ({ ch: ch() }),
            () => ({ skip: skip() }),
          ),
        client,
      );
      await tick();
      subjects.subscription.next(makeResult({ seq: 1 }));
      subjects.subscription.next({
        ...makeResult({ seq: 2 }),
        errors: [new ExchangeError('Required', { exchangeName: 'required' })],
      });
      await tick();
      expect(() => result.current.data).toThrow('1 error(s) occurred');

      if (change === 'variables') setCh('b');
      else setSkip(true);
      await tick();
      expect(result.current.data).toBeUndefined();

      setCh('a');
      setSkip(false);
      await tick();
      expect(result.current.data).toBeUndefined();

      // Nor does the event before the violation return, which would hide this error.
      subjects.subscription.next(makeResult(undefined, { errors: [{ message: 'Boom' }] }));
      await tick();
      expect(() => result.current.data).toThrow('1 error(s) occurred');

      subjects.subscription.next(makeResult({ seq: 3 }));
      await tick();
      expect(result.current.data).toEqual({ seq: 3 });
      dispose();
    },
  );
});

// Solid keeps the previous state of a store for a plain read while a query beside the subscription is loading. A
// subscription that starts then would open the previous room, and stay there.
describe('createSubscription with variables that hold a store', () => {
  type RoomVariables = { room: unknown };
  type Room = { id: () => string; variables: () => RoomVariables; change: (id: string) => void };

  const RoomChanged = {
    ...UserChanged,
    variableDefs: [{ name: 'room', type: 'Room' }],
  } as Artifact as Artifact<'subscription', 'RoomChanged', UserEvent, RoomVariables>;

  const createForm = (toVariables: (form: { room: { id: string } }) => RoomVariables) => (): Room => {
    const [form, setForm] = createStore({ room: { id: 'a' } });
    return {
      id: () => form.room.id,
      variables: () => toVariables(form),
      change: (id) => {
        setForm((draft) => {
          draft.room.id = id;
        });
      },
    };
  };

  /** Follows the users that another query has loaded. */
  const createList = (): Room => {
    const [id, setId] = createSignal('a');
    const list = createQuery(GetUserCards, () => ({ id: id() }));
    return {
      id: () => list.data.users[0]!.id,
      variables: () => ({ room: list.data.users }),
      change: setId,
    };
  };

  const withCache = () => [cacheExchange()];
  const withDedup = () => [dedupExchange(), cacheExchange()];

  it.each([
    ['a store', createForm((form) => form), withDedup, (id: string) => ({ room: { id } })],
    [
      'a store in an object',
      createForm((form) => ({ room: { by: form.room } })),
      withDedup,
      (id: string) => ({ room: { by: { id } } }),
    ],
    [
      'a store in a list',
      createForm((form) => ({ room: [form.room] })),
      withDedup,
      (id: string) => ({ room: [{ id }] }),
    ],
    [
      'a list from the data of another query',
      createList,
      withDedup,
      (id: string) => ({
        room: [id, `${id}-next`].map((member) => expect.objectContaining({ id: member }) as unknown),
      }),
    ],
    ['a store, without dedup', createForm((form) => form), withCache, (id: string) => ({ room: { id } })],
    ['a store, without a cache', createForm((form) => form), () => [], (id: string) => ({ room: { id } })],
  ])('opens the room that the page shows: %s', async (_name, createRoom, caches, toVariables) => {
    const server = createServer(caches);
    let room!: Room;
    const page = await openPage(server.client, () => {
      room = createRoom();
      createSubscription(RoomChanged, room.variables);
      const query = createQuery(GetUser, () => ({ id: room.id() }));
      return <>{`${room.id()}: ${query.data.user?.name}`}</>;
    });

    const opened: unknown[] = [];
    for (const id of ['a', 'b', 'c']) {
      if (id !== 'a') room.change(id);
      await server.settle();
      expect(page.root.textContent).toBe(`${id}: Name of ${id}`);
      opened.push(toVariables(id));
      expect(server.opened.map((variables) => JSON.parse(variables) as unknown)).toEqual(opened);
    }
  });

  it('sends the metadata that belongs to the variables', async () => {
    const server = createServer();
    const { client } = createMockClient();
    const sent: string[] = [];
    // As `subscriptionExchange` does, but this reads the metadata, too.
    (client.executeSubscription as unknown as Mock).mockImplementation(
      (_subscription: unknown, variables: unknown, options: unknown) => {
        queueMicrotask(() => sent.push(stringify([variables, options])));
        return fromValue(makeResult({}));
      },
    );
    const [store, setStore] = createStore({ id: 'a', metadata: { auth: { token: 'token of a' } } });
    const Room = () => {
      createSubscription(
        mockSubscription as MockSubscriptionWithVars,
        () => ({ ch: store.id }),
        () => ({ metadata: store.metadata }),
      );
      return null;
    };
    await openPage(server.client, () => {
      const query = createQuery(GetUser, () => ({ id: store.id }));
      return (
        <>
          {query.data.user?.name}
          <ClientProvider client={client}>
            <Room />
          </ClientProvider>
        </>
      );
    });

    await server.settle();
    setStore((draft) => {
      draft.id = 'b';
      draft.metadata.auth.token = 'token of b';
    });
    await server.settle();

    expect(sent).toEqual(['a', 'b'].map((id) => `[{"ch":"${id}"},{"metadata":{"auth":{"token":"token of ${id}"}}}]`));
  });
});

describe('createSubscription failed starts', () => {
  /** A subscription whose variable cannot be serialized, on a real client. */
  const createFailing = (options?: CreateSubscriptionOptions<Artifact<'subscription'>>) => {
    const PriceChanged: Artifact<'subscription', 'PriceChanged', unknown, { price: Money }> = {
      kind: 'subscription',
      name: 'PriceChanged',
      body: 'subscription PriceChanged($price: Money!) { priceChanged(price: $price) }',
      selections: [],
      variableDefs: [{ name: 'price', type: 'Money' }],
    };
    // An own property would already fail when the variables are compared.
    const price = Object.create({
      get amount(): number {
        throw new RangeError('Invalid price');
      },
    }) as Money;

    return createSubscription(
      PriceChanged,
      () => ({ price }),
      () => options ?? {},
    );
  };

  it('reports to onError even if nothing reads the data', async () => {
    const errors: AggregatedError[] = [];
    const { dispose } = renderPrimitive(() => {
      createFailing({ onError: (error) => void errors.push(error) });
    }, createServer().client);
    await tick();

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(AggregatedError);
    const [error] = errors[0]!.errors;
    expect(isExchangeError(error, 'subscription')).toBe(true);
    expect(error!.message).toBe('Invalid price');
    expect(error!.cause).toBeInstanceOf(RangeError);
    dispose();
  });

  it('logs the error if there is no onError', async () => {
    const log = vitest.spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => log.mockRestore());
    const { dispose } = renderPrimitive(() => {
      createFailing();
    }, createServer().client);
    await tick();

    expect(log.mock.calls).toEqual([[expect.any(RangeError)]]);
    dispose();
  });

  it('reports an error that onData throws for an event that arrives at once', async () => {
    const onError = vitest.fn<(error: AggregatedError) => void>();
    const { client } = createSyncClient([makeResult({ seq: 1 })]);
    const { dispose } = renderPrimitive(() => {
      createSubscription(mockSubscription, undefined, () => ({
        onData: () => {
          throw new Error('Bug in the app');
        },
        onError,
      }));
    }, client);
    await tick();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0].errors[0]!.message).toBe('Bug in the app');
    dispose();
  });

  it('sends the error to the error boundary, and leaves it when the variables change', async () => {
    const onError = vitest.fn();
    const { client, subjects } = createMockClient();
    vitest.mocked(client).executeSubscription.mockImplementationOnce(() => {
      throw new RangeError('Invalid time value');
    });
    const [ch, setCh] = createSignal('a');
    const { result, dispose } = renderPrimitive(
      () =>
        createSubscription(
          mockSubscription as MockSubscriptionWithVars,
          () => ({ ch: ch() }),
          () => ({ onError }),
        ),
      client,
    );
    await tick();
    expect(() => result.current.data).toThrow('Invalid time value');
    expect(onError).toHaveBeenCalledTimes(1);

    setCh('b');
    await tick();
    subjects.subscription.next(makeResult({ ch: 'b' }));
    await tick();
    expect(result.current.data).toEqual({ ch: 'b' });
    dispose();
  });
});

describe('createSubscription reset', () => {
  const failed = 'failed: 1 error(s) occurred';

  it('dismisses an error without data, but not the next one', async () => {
    const onError = vitest.fn();
    const server = createServer();
    const { page } = await openRoom(server, { onError });
    await server.fail('a');
    expect(page.root.textContent).toBe(failed);

    page.reset();
    await tick();
    expect(page.root.textContent).toBe('a: nothing yet');
    expect(onError).toHaveBeenCalledTimes(1);

    await server.fail('a');
    expect(page.root.textContent).toBe(failed);
    expect(onError).toHaveBeenCalledTimes(2);

    page.reset();
    await tick();
    expect(page.root.textContent).toBe('a: nothing yet');

    await server.emit('a', 'Recovered');
    expect(page.root.textContent).toBe('a: Recovered');
    expect(server.log).toEqual(['open a']);
  });

  it('shows nothing after a @required violation until the next event, also when the subscription starts over', async () => {
    const { client, subjects } = createMockClient();
    const [ch, setCh] = createSignal('a');
    const [skip, setSkip] = createSignal(false);
    const page = await openPage(client, () => {
      const subscription = createSubscription(
        mockSubscription as MockSubscriptionWithVars,
        () => ({ ch: ch() }),
        () => ({ skip: skip() }),
      );
      return <>{JSON.stringify(subscription.data) ?? 'nothing yet'}</>;
    });
    subjects.subscription.next(makeResult({ seq: 1 }));
    subjects.subscription.next({
      ...makeResult({ seq: 2 }),
      errors: [new ExchangeError('Required', { exchangeName: 'required' })],
    });
    await tick();
    expect(page.root.textContent).toBe(failed);

    page.reset();
    await tick();
    expect(page.root.textContent).toBe('nothing yet');

    setSkip(true);
    await tick();
    expect(page.root.textContent).toBe('nothing yet');

    setCh('b');
    await tick();
    setCh('a');
    setSkip(false);
    await tick();
    expect(page.root.textContent).toBe('nothing yet');

    subjects.subscription.next(makeResult({ seq: 3 }));
    await tick();
    expect(page.root.textContent).toBe('{"seq":3}');
  });

  it('dismisses the error in every error boundary that shows it', async () => {
    const server = createServer();
    const resets: (() => void)[] = [];
    const page = await openPage(server.client, () => {
      const subscription = createSubscription(UserChanged, () => ({ id: 'a' }));
      const Part = () => (
        <Errored
          fallback={(error, reset) => {
            resets.push(reset);
            return <p>{`failed: ${(error() as Error).message}`}</p>;
          }}
        >
          <p>{nameOf(subscription)}</p>
        </Errored>
      );
      return (
        <>
          <Part />
          <Part />
        </>
      );
    });
    const texts = () => [...page.root.querySelectorAll('p')].map((node) => node.textContent);
    await server.fail('a');
    expect(texts()).toEqual([failed, failed]);

    resets[0]!();
    await tick();
    expect(texts()).toEqual(['nothing yet', 'nothing yet']);

    await server.emit('a', 'Recovered');
    expect(texts()).toEqual(['Recovered', 'Recovered']);
  });

  it('does not subscribe again after the server has completed the stream', async () => {
    const server = createServer();
    const { page } = await openRoom(server);
    await server.fail('a');
    server.complete('a');
    const log = [...server.log];

    page.reset();
    await tick();

    expect(page.root.textContent).toBe('a: nothing yet');
    expect(server.log).toEqual(log);
  });

  it('starts again after a failed start', async () => {
    const onError = vitest.fn();
    const { client, subjects } = createMockClient();
    vitest.mocked(client).executeSubscription.mockImplementationOnce(() => {
      throw new RangeError('Invalid time value');
    });
    const page = await openPage(client, () => {
      const subscription = createSubscription(mockSubscription, undefined, () => ({ onError }));
      return <>{JSON.stringify(subscription.data) ?? 'nothing yet'}</>;
    });
    expect(page.root.textContent).toBe('failed: Invalid time value');

    page.reset();
    await tick();
    expect(page.root.textContent).toBe('nothing yet');

    subjects.subscription.next(makeResult({ seq: 1 }));
    await tick();
    expect(page.root.textContent).toBe('{"seq":1}');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it.each(['shown', 'dismissed'])(
    'leaves an error as it is when the variables load, but turn out the same: %s',
    async (state) => {
      const server = createServer();
      const answers: ((id: string) => void)[] = [];
      const [version, setVersion] = createSignal(1);
      let subscription!: Subscription<typeof UserChanged>;
      const page = await openPage(server.client, () => {
        const id = createMemo(() => {
          version();
          return new Promise<string>((resolve) => {
            answers.push(resolve);
          });
        });
        subscription = createSubscription(UserChanged, () => ({ id: id() }));
        return <>{nameOf(subscription)}</>;
      });
      answers.shift()!('a');
      await tick();
      await server.fail('a');
      if (state === 'dismissed') page.reset();
      await tick();
      const text = state === 'dismissed' ? 'nothing yet' : failed;
      expect(page.root.textContent).toBe(text);

      setVersion(2);
      await tick();
      answers.shift()!('a');
      await tick();

      expect(page.root.textContent).toBe(text);
      expect(server.log).toEqual(['open a']);
      // A component that reads the data from now on gets the same.
      if (state === 'shown') expect(() => subscription.data).toThrow('1 error(s) occurred');
      else expect(subscription.data).toBeUndefined();
    },
  );
});

describe('createSubscription callbacks', () => {
  it('does not fire onData on reset, only on real events', async () => {
    const onData = vitest.fn();
    const { client, subjects } = createMockClient();
    const [ch, setCh] = createSignal('a');
    const { dispose } = renderPrimitive(
      () =>
        createSubscription(
          mockSubscription as MockSubscriptionWithVars,
          () => ({ ch: ch() }),
          () => ({ onData }),
        ),
      client,
    );
    await tick();

    subjects.subscription.next(makeResult({ ch: 'a', seq: 1 }));
    expect(onData).toHaveBeenCalledTimes(1);

    setCh('b');
    await tick();
    expect(onData).toHaveBeenCalledTimes(1);

    subjects.subscription.next(makeResult({ ch: 'b', seq: 1 }));

    expect(onData).toHaveBeenCalledTimes(2);
    expect(onData).toHaveBeenLastCalledWith({ ch: 'b', seq: 1 });
    dispose();
  });

  it('calls onData once per event even when renders are merged', async () => {
    const onData = vitest.fn();
    const { client, subjects } = createMockClient();
    let runs = 0;
    const { result, dispose } = renderPrimitive(() => {
      const subscription = createSubscription(mockSubscription, undefined, () => ({ onData }));
      createEffect(
        () => {
          runs += 1;
          return subscription.data;
        },
        () => {},
      );
      return subscription;
    }, client);
    await tick();
    expect(runs).toBe(1);

    for (const seq of [1, 2, 3]) subjects.subscription.next(makeResult({ seq }));
    await tick();

    expect(onData.mock.calls).toEqual([[{ seq: 1 }], [{ seq: 2 }], [{ seq: 3 }]]);
    expect(result.current.data).toEqual({ seq: 3 });
    expect(runs).toBe(2);
    dispose();
  });

  it.each(['at once', 'later'])('allows writing a signal inside onData and onError: events %s', async (time) => {
    const results = [
      makeResult({ seq: 1 }),
      makeResult(undefined, { errors: [{ message: 'Boom' }] }),
      makeResult({ seq: 2 }),
    ];
    const { client, subjects } = createMockClient();
    const { client: syncClient } = createSyncClient(results);
    const [events, setEvents] = createSignal<string[]>([]);

    const { result, dispose } = renderPrimitive(
      () =>
        createSubscription(mockSubscription, undefined, () => ({
          onData: (data) => {
            setEvents((previous) => [...previous, JSON.stringify(data)]);
          },
          onError: (error) => {
            setEvents((previous) => [...previous, error.errors[0]!.message]);
          },
        })),
      time === 'at once' ? syncClient : client,
    );
    expect(result.current.data).toBeUndefined();
    await tick();
    if (time === 'later') for (const item of results) subjects.subscription.next(item);
    await tick();

    expect(events()).toEqual(['{"seq":1}', 'Boom', '{"seq":2}']);
    expect(result.current.data).toEqual({ seq: 2 });
    dispose();
  });

  it('reports an error that onData throws to onError', async () => {
    const errors: AggregatedError[] = [];
    const server = createServer();
    const { page } = await openRoom(server, {
      onData: () => {
        throw new Error('Bug in the app');
      },
      onError: (error) => void errors.push(error),
    });

    await server.emit('a', 'First');

    expect(errors).toHaveLength(1);
    expect(errors[0]!.errors[0]!.message).toBe('Bug in the app');
    expect(isExchangeError(errors[0]!.errors[0], 'subscription')).toBe(true);
    expect(page.root.textContent).toBe('a: First');
  });
});

describe('createSubscription event identity', () => {
  it('re-runs a whole-data reader exactly once per event', async () => {
    const { client, subjects } = createMockClient();
    let runs = 0;

    const { result, dispose } = renderPrimitive(() => {
      const subscription = createSubscription(mockSubscription);

      createEffect(
        () => {
          void subscription.data;
          runs += 1;
        },
        () => {},
      );

      return subscription;
    }, client);
    await tick();

    expect(runs).toBe(1);

    subjects.subscription.next(makeResult({ ch: 'a', seq: 1 }));
    await tick();
    expect(runs).toBe(2);

    subjects.subscription.next(makeResult({ ch: 'a', seq: 2 }));
    await tick();

    expect(runs).toBe(3);
    expect(result.current.data).toEqual({ ch: 'a', seq: 2 });
    dispose();
  });

  it('notifies the readers of data and metadata only when that one changes', async () => {
    const { client, subjects } = createMockClient();
    const runs = { data: 0, metadata: 0 };
    const { dispose } = renderPrimitive(() => {
      const subscription = createSubscription(mockSubscription);
      for (const field of ['data', 'metadata'] as const) {
        createEffect(
          () => {
            void subscription[field];
            runs[field] += 1;
          },
          () => {},
        );
      }
      return subscription;
    }, client);
    await tick();

    subjects.subscription.next(makeResult({ seq: 1 }));
    await tick();
    expect(runs).toEqual({ data: 2, metadata: 1 });

    subjects.subscription.next({
      ...makeResult(undefined, { metadata: { source: 'ws' } as OperationResult['metadata'] }),
      errors: [new GraphQLError('Boom')],
    });
    await tick();
    expect(runs).toEqual({ data: 2, metadata: 2 });
    dispose();
  });

  it('leaves an already captured payload untouched when the next event arrives', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createSubscription(mockSubscription), client);
    await tick();

    subjects.subscription.next(makeResult({ ch: 'a', seq: 1 }));
    await tick();
    const first = result.current.data;
    expect(first).toEqual({ ch: 'a', seq: 1 });

    subjects.subscription.next(makeResult({ ch: 'a', seq: 2 }));
    await tick();

    expect(first).toEqual({ ch: 'a', seq: 1 });
    expect(result.current.data).toEqual({ ch: 'a', seq: 2 });
    expect(result.current.data).not.toBe(first);
    dispose();
  });
});
