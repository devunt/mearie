import { afterEach, describe, it, expect, type Mock } from 'vitest';
import { Errored, Loading, action, createEffect, createMemo, createSignal, createStore, flush } from 'solid-js';
import { render } from '@solidjs/web';
import type { Artifact, Client, Exchange, MutationOptions, OperationResult } from '@mearie/core';
import { AggregatedError, cacheExchange, createClient, httpExchange, isAggregatedError } from '@mearie/core';
import { fromPromise, fromValue, makeSubject, mergeMap, pipe } from '@mearie/core/stream';
import { ClientProvider } from './client-provider.ts';
import { createMutation, type Mutation } from './create-mutation.ts';
import { createQuery } from './create-query.ts';
import { answerUser } from './ssr-fixtures.tsx';
import { GetUser, LikeUser, Money, scalars, schema } from './test-schema.ts';
import { createMockClient, createTestClient, renderPrimitive, mockMutation, makeResult, tick } from './test-utils.tsx';

let cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

const failure = (message: string): OperationResult => makeResult(undefined, { errors: [{ message }] });

/** A client whose calls wait until the test answers them, each on its own. */
const createCalls = () => {
  const { client } = createMockClient();
  const calls: ReturnType<typeof makeSubject<OperationResult>>[] = [];
  (client.executeMutation as unknown as Mock).mockImplementation(() => {
    const call = makeSubject<OperationResult>();
    calls.push(call);
    return call.source;
  });

  /** Answers a call, then lets everything that follows from it happen. */
  const answer = async (index: number, result: OperationResult): Promise<void> => {
    calls[index]!.next(result);
    calls[index]!.complete();
    await tick();
  };

  return { client, answer };
};

type State = Mutation<typeof mockMutation>[1];

const describeState = (state: State): string =>
  [
    state.loading ? 'loading' : 'idle',
    `data: ${(state.data as { id: string } | undefined)?.id}`,
    `error: ${state.error?.errors[0]?.message}`,
  ].join(', ');

/** Shows the state of a mutation on the screen, next to a signal and an input of the app. */
const renderMutation = (client: Client) => {
  const root = document.createElement('div');
  const [note, setNote] = createSignal('old');
  const [draft, setDraft] = createSignal('');
  let mutation: Mutation<typeof mockMutation> | undefined;

  const Host = () => {
    mutation = createMutation(mockMutation);
    const [, state] = mutation;
    return <p>{describeState(state)}</p>;
  };

  const dispose = render(
    () => (
      <ClientProvider client={client}>
        <Errored fallback={<p>failed</p>}>
          <Loading fallback={<p>waiting</p>}>
            <Host />
            <i>{note()}</i>
            <input value={draft()} onInput={(event) => setDraft(event.currentTarget.value)} />
          </Loading>
        </Errored>
      </ClientProvider>
    ),
    root,
  );
  // Events are delegated to the document.
  document.body.append(root);
  cleanups.push(dispose, () => root.remove());
  flush();

  const [execute, state] = mutation!;
  const screen = (): string | null => root.querySelector('p')!.textContent;
  const shownNote = (): string | null => root.querySelector('i')!.textContent;

  const input = root.querySelector('input')!;

  /** Types at the end of the input, as a user does. */
  const type = async (text: string): Promise<void> => {
    input.value += text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  };

  return { execute, state, screen, shownNote, setNote, input, type, setDraft, dispose };
};

describe('createMutation', () => {
  it('should have correct initial state', () => {
    const { client } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createMutation(mockMutation), client);

    const [, state] = result.current;
    expect(state.loading).toBe(false);
    expect(state.data).toBeUndefined();
    expect(state.error).toBeUndefined();
    dispose();
  });

  it('should execute and return data on success', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createMutation(mockMutation), client);

    const [execute, state] = result.current;

    const promise = execute();
    await Promise.resolve();

    expect(state.loading).toBe(true);

    subjects.mutation.next(makeResult({ id: '1' }));
    subjects.mutation.complete();

    const data = await promise;
    expect(data).toEqual({ id: '1' });
    expect(state.loading).toBe(false);
    expect(state.data).toEqual({ id: '1' });
    expect(state.error).toBeUndefined();
    dispose();
  });

  it('should throw AggregatedError on GraphQL errors', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createMutation(mockMutation), client);

    const [execute, state] = result.current;

    const promise = execute();

    subjects.mutation.next(makeResult(undefined, { errors: [{ message: 'Validation failed' }] }));
    subjects.mutation.complete();

    await expect(promise).rejects.toThrow(AggregatedError);
    expect(state.error).toBeInstanceOf(AggregatedError);
    expect(state.loading).toBe(false);
    dispose();
  });

  it('should handle network errors', async () => {
    const { client } = createMockClient();
    (client.executeMutation as unknown as Mock).mockReturnValue(() => {
      throw new Error('Network error');
    });

    const { result, dispose } = renderPrimitive(() => createMutation(mockMutation), client);

    const [execute, state] = result.current;

    await expect(execute()).rejects.toThrow('Network error');
    expect(state.loading).toBe(false);
    dispose();
  });

  it('should reset state on sequential executions', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createMutation(mockMutation), client);

    const [execute, state] = result.current;

    const promise1 = execute();
    subjects.mutation.next(makeResult({ id: '1' }));
    subjects.mutation.complete();
    await promise1;

    expect(state.data).toEqual({ id: '1' });

    const newSubject = makeSubject<OperationResult>();
    (client.executeMutation as unknown as Mock).mockReturnValue(newSubject.source);

    const promise2 = execute();
    await Promise.resolve();

    expect(state.loading).toBe(true);
    expect(state.error).toBeUndefined();

    newSubject.next(makeResult({ id: '2' }));
    newSubject.complete();
    await promise2;

    expect(state.data).toEqual({ id: '2' });
    dispose();
  });

  it('should forward variables', async () => {
    const mockMutationWithVars: Artifact<'mutation', 'TestMutation', unknown, { name: string }> = {
      kind: 'mutation',
      name: 'TestMutation',
      body: 'mutation TestMutation { updateUser { id } }',
      selections: [],
    };
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createMutation(mockMutationWithVars), client);

    const [execute] = result.current;

    const promise = execute({ name: 'test' });

    subjects.mutation.next(makeResult({ id: '1' }));
    subjects.mutation.complete();
    await promise;

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(client.executeMutation).toHaveBeenCalledWith(mockMutationWithVars, { name: 'test' }, undefined);
    dispose();
  });

  it('should expose metadata', async () => {
    const { client, subjects } = createMockClient();
    const { result, dispose } = renderPrimitive(() => createMutation(mockMutation), client);

    const [execute, state] = result.current;

    const promise = execute();

    const testMetadata = { cache: { stale: true } };
    subjects.mutation.next(makeResult({ id: '1' }, { metadata: testMetadata }));
    subjects.mutation.complete();
    await promise;

    expect(state.metadata).toEqual(testMetadata);
    dispose();
  });

  it('keeps the data while the next call runs and after it failed', async () => {
    const { client, answer } = createCalls();
    const { execute, screen } = renderMutation(client);

    const first = execute();
    await answer(0, makeResult({ id: 'a' }));
    await first;

    const second = execute();
    await Promise.resolve();
    expect(screen()).toBe('loading, data: a, error: undefined');

    const rejection = expect(second).rejects.toThrow(AggregatedError);
    await answer(1, failure('B failed'));
    await rejection;
    expect(screen()).toBe('idle, data: a, error: B failed');
  });

  it('clears the previous error when a new call starts', async () => {
    const { client, answer } = createCalls();
    const { execute, state, screen } = renderMutation(client);

    const first = execute().catch((error: unknown) => error);
    await answer(0, { ...failure('A failed'), metadata: { cache: { stale: true } } });
    expect(state.error).toBeInstanceOf(AggregatedError);
    expect(await first).toBe(state.error);
    expect(screen()).toBe('idle, data: undefined, error: A failed');
    expect(state.metadata).toEqual({ cache: { stale: true } });

    const second = execute();
    await Promise.resolve();
    expect(screen()).toBe('loading, data: undefined, error: undefined');
    expect(state.metadata).toBeUndefined();

    await answer(1, makeResult({ id: 'b' }));
    await second;
    expect(screen()).toBe('idle, data: b, error: undefined');
  });

  it('rejects without reaching the error boundary', async () => {
    const { client, answer } = createCalls();
    const { execute, screen } = renderMutation(client);

    const rejection = expect(execute()).rejects.toThrow(AggregatedError);
    await answer(0, failure('A failed'));

    await rejection;
    expect(screen()).toBe('idle, data: undefined, error: A failed');
  });

  it('shows the result by the time the promise settles', async () => {
    const { client, answer } = createCalls();
    const { execute, screen } = renderMutation(client);

    const seen: (string | null)[] = [];
    const first = execute().then(() => seen.push(screen()));
    await answer(0, makeResult({ id: 'a' }));
    await first;
    const second = execute().catch(() => seen.push(screen()));
    await answer(1, failure('B failed'));
    await second;

    expect(seen).toEqual(['idle, data: a, error: undefined', 'idle, data: a, error: B failed']);
  });

  it('runs an effect on the data once per result', async () => {
    const { client, answer } = createCalls();
    const seen: unknown[] = [];
    const { result, dispose } = renderPrimitive(() => {
      const mutation = createMutation(mockMutation);
      createEffect(
        () => mutation[1].data,
        (data) => void seen.push(data),
      );
      return mutation;
    }, client);
    cleanups.push(dispose);
    const [execute] = result.current;
    await tick();

    for (const [index, id] of ['a', 'b'].entries()) {
      const promise = execute();
      await tick();
      await answer(index, makeResult({ id }));
      await promise;
    }

    expect(seen).toEqual([undefined, { id: 'a' }, { id: 'b' }]);
  });

  it('settles after unmount without diagnostics', async () => {
    const { client, answer } = createCalls();
    const { execute, dispose } = renderMutation(client);

    const first = execute();
    const rejection = expect(execute()).rejects.toThrow(AggregatedError);
    flush();
    dispose();
    const third = execute();
    flush();

    await answer(0, makeResult({ id: 'a' }));
    await answer(1, failure('B failed'));
    await answer(2, makeResult({ id: 'c' }));

    expect(await first).toEqual({ id: 'a' });
    await rejection;
    expect(await third).toEqual({ id: 'c' });
  });

  it('can be called in an effect callback', async () => {
    const { client, answer } = createCalls();
    let promise: Promise<unknown> | undefined;
    const { result, dispose } = renderPrimitive(() => {
      const mutation = createMutation(mockMutation);
      createEffect(
        () => {},
        () => {
          promise = mutation[0]();
        },
      );
      return mutation;
    }, client);
    cleanups.push(dispose);
    const [, state] = result.current;

    await tick();
    expect(state.loading).toBe(true);

    await answer(0, makeResult({ id: 'a' }));
    expect(await promise).toEqual({ id: 'a' });
    expect(describeState(state)).toBe('idle, data: a, error: undefined');
  });

  it('shows loading one microtask after the call', async () => {
    const { client } = createCalls();
    const { execute, state, screen } = renderMutation(client);

    void execute();
    flush();
    expect(state.loading).toBe(false);

    await Promise.resolve();
    expect(state.loading).toBe(true);
    expect(screen()).toBe('loading, data: undefined, error: undefined');
  });

  it('shows a result that is there at once by the time the promise settles', async () => {
    const { client } = createCalls();
    const { execute, screen } = renderMutation(client);

    (client.executeMutation as unknown as Mock).mockReturnValue(fromValue(makeResult({ id: 'a' })));
    await execute();
    expect(screen()).toBe('idle, data: a, error: undefined');

    (client.executeMutation as unknown as Mock).mockReturnValue(fromValue(failure('B failed')));
    await expect(execute()).rejects.toThrow(AggregatedError);
    expect(screen()).toBe('idle, data: a, error: B failed');
  });

  it('keeps the state up to date after unmount', async () => {
    const { client, answer } = createCalls();
    const { execute, state, dispose } = renderMutation(client);

    const first = execute();
    // Before the state had a chance to change.
    dispose();
    await tick();
    expect(describeState(state)).toBe('loading, data: undefined, error: undefined');

    await answer(0, makeResult({ id: 'a' }));
    await first;
    expect(describeState(state)).toBe('idle, data: a, error: undefined');

    const rejection = expect(execute()).rejects.toThrow(AggregatedError);
    await answer(1, failure('B failed'));
    await rejection;
    expect(describeState(state)).toBe('idle, data: a, error: B failed');
  });

  it('can be read as it is while something that depends on it is loading', async () => {
    const { client, answer } = createCalls();
    const loaded = Promise.withResolvers<void>();
    const root = document.createElement('div');
    let mutation: Mutation<typeof mockMutation> | undefined;

    const Host = () => {
      mutation = createMutation(mockMutation);
      const [, state] = mutation;
      const dependent = createMemo(() => {
        const text = `${describeState(state)}, ${state.metadata ? 'stale' : 'fresh'}`;
        return text === 'idle, data: undefined, error: undefined, fresh' ? text : loaded.promise.then(() => text);
      });
      return <p>{dependent()}</p>;
    };

    cleanups.push(
      render(
        () => (
          <ClientProvider client={client}>
            <Loading fallback="waiting">
              <Host />
            </Loading>
          </ClientProvider>
        ),
        root,
      ),
    );
    await tick();
    const [execute, state] = mutation!;

    const first = execute();
    await tick();
    expect(state.loading).toBe(true);

    await answer(0, makeResult({ id: 'a' }, { metadata: { cache: { stale: true } } }));
    await first;
    expect(describeState(state)).toBe('idle, data: a, error: undefined');
    expect(state.metadata).toEqual({ cache: { stale: true } });

    const rejection = expect(execute()).rejects.toThrow(AggregatedError);
    await answer(1, failure('B failed'));
    await rejection;
    expect(describeState(state)).toBe('idle, data: a, error: B failed');
    expect(state.metadata).toBeUndefined();
    expect(root.textContent).toBe('idle, data: undefined, error: undefined, fresh');

    loaded.resolve();
    await tick();
    expect(root.textContent).toBe('idle, data: a, error: B failed, fresh');
  });

  it('can be called in the component body', async () => {
    const { client, answer } = createCalls();
    let promise: Promise<unknown> | undefined;
    const { result, dispose } = renderPrimitive(() => {
      const mutation = createMutation(mockMutation);
      promise = mutation[0]();
      return mutation;
    }, client);
    cleanups.push(dispose);
    const [, state] = result.current;

    await tick();
    expect(state.loading).toBe(true);

    await answer(0, makeResult({ id: 'a' }));
    expect(await promise).toEqual({ id: 'a' });
    expect(describeState(state)).toBe('idle, data: a, error: undefined');
  });

  describe('writes of the app next to a call', () => {
    it.each(['before', 'after'])('shows a write made %s the call in the same handler', async (order) => {
      const { client, answer } = createCalls();
      const { execute, screen, shownNote, setNote } = renderMutation(client);

      if (order === 'before') setNote('new');
      void execute();
      if (order === 'after') setNote('new');
      await tick();
      expect(shownNote()).toBe('new');
      expect(screen()).toBe('loading, data: undefined, error: undefined');

      await answer(0, makeResult({ id: 'a' }));
      expect(screen()).toBe('idle, data: a, error: undefined');
    });

    it.each(['before', 'after'])('shows a write made %s the call while an older call runs', async (order) => {
      const { client } = createCalls();
      const { execute, shownNote, setNote } = renderMutation(client);
      void execute();
      await tick();

      if (order === 'before') setNote('new');
      void execute();
      if (order === 'after') setNote('new');
      await tick();
      expect(shownNote()).toBe('new');
    });

    it.each([
      ['before', 'waits for its call'],
      ['after', 'waits for its call'],
      ['before', 'goes on'],
      ['after', 'goes on'],
    ])('shows a write made %s the call while an action with the same mutation %s', async (order, stage) => {
      const { client, answer } = createCalls();
      const { execute, screen, shownNote, setNote } = renderMutation(client);
      const rest = Promise.withResolvers<void>();

      const save = action(function* () {
        yield execute();
        yield rest.promise;
      })();
      await tick();
      if (stage === 'goes on') await answer(0, makeResult({ id: 'a' }));

      if (order === 'before') setNote('new');
      void execute();
      if (order === 'after') setNote('new');
      await tick();
      expect(shownNote()).toBe('new');
      expect(screen()).toContain('loading');

      if (stage !== 'goes on') await answer(0, makeResult({ id: 'a' }));
      rest.resolve();
      await save;
    });

    it('shows a write made after the call while an action that began right after an older call goes on', async () => {
      const { client, answer } = createCalls();
      const { execute, screen, shownNote, setNote, input, setDraft } = renderMutation(client);
      const rest = Promise.withResolvers<void>();
      const fail = async (index: number, call: Promise<unknown>) => {
        const rejection = expect(call).rejects.toThrow(AggregatedError);
        await answer(index, failure(`Failure ${index}`));
        await rejection;
      };
      await fail(0, execute());

      // The call clears the error, in the tick that the action begins in.
      const older = execute();
      const save = action(function* () {
        setDraft('saving');
        yield rest.promise;
      })();
      await tick();
      expect(screen()).toBe('loading, data: undefined, error: undefined');
      await fail(1, older);

      void execute();
      setNote('new');
      await tick();
      expect(shownNote()).toBe('new');
      expect(input.value).toBe('');

      rest.resolve();
      await save;
      await tick();
      expect(input.value).toBe('saving');
    });

    it('clears an input that the user then goes on typing in', async () => {
      const { client, answer } = createCalls();
      const { execute, input, type, setDraft } = renderMutation(client);
      await type('Hello');

      setDraft('');
      void execute();
      await tick();
      expect(input.value).toBe('');

      await type('a');
      await type('b');
      expect(input.value).toBe('ab');

      await answer(0, makeResult({ id: 'a' }));
      expect(input.value).toBe('ab');
    });
  });

  describe('concurrent calls', () => {
    it('starts loading once for two calls in the same tick', async () => {
      const { client, answer } = createCalls();
      const seen: string[] = [];
      const { result, dispose } = renderPrimitive(() => {
        const mutation = createMutation(mockMutation);
        createEffect(
          () => describeState(mutation[1]),
          (state) => void seen.push(state),
        );
        return mutation;
      }, client);
      cleanups.push(dispose);
      const [execute] = result.current;
      await tick();

      void execute();
      void execute();
      await tick();
      await answer(1, makeResult({ id: 'b' }));
      await answer(0, makeResult({ id: 'a' }));

      expect(seen).toEqual([
        'idle, data: undefined, error: undefined',
        'loading, data: undefined, error: undefined',
        'loading, data: b, error: undefined',
        'idle, data: b, error: undefined',
      ]);
    });

    it('stays loading until every concurrent call settles, and reports the last started call', async () => {
      const { client, answer } = createCalls();
      const { execute, screen } = renderMutation(client);

      const first = execute();
      await tick();
      const second = execute();
      await tick();

      await answer(1, makeResult({ id: 'b' }));
      expect(await second).toEqual({ id: 'b' });
      expect(screen()).toBe('loading, data: b, error: undefined');

      await answer(0, makeResult({ id: 'a' }));
      expect(await first).toEqual({ id: 'a' });
      expect(screen()).toBe('idle, data: b, error: undefined');
    });

    it('ignores the result of an older call that settles first', async () => {
      const { client, answer } = createCalls();
      const { execute, screen } = renderMutation(client);

      const first = execute();
      const second = execute();
      await answer(0, makeResult({ id: 'a' }));
      expect(await first).toEqual({ id: 'a' });
      expect(screen()).toBe('loading, data: undefined, error: undefined');

      await answer(1, makeResult({ id: 'b' }));
      expect(await second).toEqual({ id: 'b' });
      expect(screen()).toBe('idle, data: b, error: undefined');
    });

    it('ignores the failure of an older call', async () => {
      const { client, answer } = createCalls();
      const { execute, state, screen } = renderMutation(client);

      const rejection = expect(execute()).rejects.toThrow(AggregatedError);
      const second = execute();
      await answer(1, makeResult({ id: 'b' }, { metadata: { cache: { stale: true } } }));
      await second;

      await answer(0, failure('A failed'));
      await rejection;
      expect(screen()).toBe('idle, data: b, error: undefined');
      expect(state.metadata).toEqual({ cache: { stale: true } });
    });

    it('keeps the failure of the last started call when an older one succeeds', async () => {
      const { client, answer } = createCalls();
      const { execute, screen } = renderMutation(client);

      const first = execute();
      const rejection = expect(execute()).rejects.toThrow(AggregatedError);
      await answer(1, failure('B failed'));
      await rejection;
      expect(screen()).toBe('loading, data: undefined, error: B failed');

      await answer(0, makeResult({ id: 'a' }));
      await first;
      expect(screen()).toBe('idle, data: undefined, error: B failed');
    });
  });

  describe('inside a user action', () => {
    it('shows loading immediately inside a user action', async () => {
      const { client, answer } = createCalls();
      const { execute, screen, shownNote, setNote } = renderMutation(client);

      const save = action(function* () {
        setNote('new');
        yield execute();
      })();
      await Promise.resolve();

      expect(screen()).toBe('loading, data: undefined, error: undefined');
      expect(shownNote()).toBe('old');

      await answer(0, makeResult({ id: 'a' }));
      await save;
      expect(screen()).toBe('idle, data: a, error: undefined');
      expect(shownNote()).toBe('new');
    });

    it('shows the result while the action goes on', async () => {
      const { client, answer } = createCalls();
      const { execute, screen, shownNote, setNote } = renderMutation(client);
      const rest = Promise.withResolvers<void>();

      const save = action(function* () {
        setNote('new');
        yield execute();
        yield rest.promise;
      })();
      await answer(0, makeResult({ id: 'a' }));
      expect(screen()).toBe('idle, data: a, error: undefined');
      expect(shownNote()).toBe('old');

      rest.resolve();
      await save;
      await tick();
      expect(screen()).toBe('idle, data: a, error: undefined');
      expect(shownNote()).toBe('new');
    });

    it('shows a failure that the action catches while it goes on', async () => {
      const { client, answer } = createCalls();
      const { execute, state, screen } = renderMutation(client);
      const rest = Promise.withResolvers<void>();
      let caught: unknown;

      const save = action(function* () {
        try {
          yield execute();
        } catch (error) {
          caught = error;
        }
        yield rest.promise;
      })();
      await answer(0, failure('A failed'));
      expect(screen()).toBe('idle, data: undefined, error: A failed');
      expect(caught).toBe(state.error);

      rest.resolve();
      await save;
      await tick();
      expect(screen()).toBe('idle, data: undefined, error: A failed');
    });

    it('gives an async generator the result of each of its calls', async () => {
      const { client, answer } = createCalls();
      const { execute, screen } = renderMutation(client);
      const results: unknown[] = [];

      const save = action(async function* () {
        results.push(await execute());
        yield;
        try {
          await execute();
        } catch (error) {
          results.push(isAggregatedError(error) && error.errors[0]?.message);
        }
        yield;
        results.push(...((yield Promise.all([execute(), execute()])) as unknown[]));
      })();
      await answer(0, makeResult({ id: 'a' }));
      expect(screen()).toBe('loading, data: a, error: undefined');
      await answer(1, failure('B failed'));
      expect(screen()).toBe('loading, data: a, error: undefined');
      await answer(3, makeResult({ id: 'd' }));
      expect(screen()).toBe('loading, data: d, error: undefined');
      await answer(2, makeResult({ id: 'c' }));

      await save;
      expect(results).toEqual([{ id: 'a' }, 'B failed', { id: 'c' }, { id: 'd' }]);
      expect(screen()).toBe('idle, data: d, error: undefined');
    });

    it.each(['returns', 'throws'])('follows a call that the action does not wait for when it %s', async (end) => {
      const { client, answer } = createCalls();
      const { execute, screen } = renderMutation(client);
      let promise: Promise<unknown> | undefined;

      // eslint-disable-next-line require-yield
      const save = action(function* () {
        promise = execute();
        if (end === 'throws') throw new Error('Stopped');
      })();
      await (end === 'throws' ? expect(save).rejects.toThrow('Stopped') : save);
      await tick();
      expect(screen()).toBe('loading, data: undefined, error: undefined');

      await answer(0, makeResult({ id: 'a' }));
      expect(await promise).toEqual({ id: 'a' });
      expect(screen()).toBe('idle, data: a, error: undefined');
    });

    it('reports a direct call that starts while the action goes on', async () => {
      const { client, answer } = createCalls();
      const { execute, screen } = renderMutation(client);
      const rest = Promise.withResolvers<void>();

      const save = action(function* () {
        yield execute();
        yield rest.promise;
      })();
      await answer(0, makeResult({ id: 'a' }));

      const direct = execute();
      await Promise.resolve();
      expect(screen()).toBe('loading, data: a, error: undefined');
      await answer(1, makeResult({ id: 'b' }));
      expect(await direct).toEqual({ id: 'b' });
      expect(screen()).toBe('idle, data: b, error: undefined');

      rest.resolve();
      await save;
      await tick();
      expect(screen()).toBe('idle, data: b, error: undefined');
    });
  });

  it.each(['first', 'second'])('lets the %s of two actions with the same mutation end on its own', async (ending) => {
    const { client, answer } = createCalls();
    const { execute, screen, shownNote, setNote, input, setDraft } = renderMutation(client);
    const rests = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];

    const first = action(function* () {
      setNote('first');
      yield execute();
      yield rests[0]!.promise;
    })();
    await tick();
    const second = action(function* () {
      setDraft('second');
      yield execute();
      yield rests[1]!.promise;
    })();
    await tick();
    await answer(0, makeResult({ id: 'a' }));
    await answer(1, makeResult({ id: 'b' }));
    expect(screen()).toBe('idle, data: b, error: undefined');
    expect([shownNote(), input.value]).toEqual(['old', '']);

    if (ending === 'first') {
      rests[0]!.resolve();
      await first;
      await tick();
      expect([shownNote(), input.value]).toEqual(['first', '']);
    } else {
      rests[1]!.resolve();
      await second;
      await tick();
      expect([shownNote(), input.value]).toEqual(['old', 'second']);
    }

    for (const rest of rests) rest.resolve();
    await Promise.all([first, second]);
    await tick();
    expect([shownNote(), input.value]).toEqual(['first', 'second']);
  });

  describe('errors that are not from the response', () => {
    it('rejects without setting the error when the stream throws', async () => {
      const { client, answer } = createCalls();
      const { execute, screen } = renderMutation(client);
      const first = execute();
      await answer(0, makeResult({ id: 'a' }));
      await first;

      (client.executeMutation as unknown as Mock).mockReturnValue(() => {
        throw new Error('Network error');
      });
      await expect(execute()).rejects.toThrow('Network error');
      expect(screen()).toBe('idle, data: a, error: undefined');
    });

    it('sets the error when the stream throws an AggregatedError', async () => {
      const { client } = createCalls();
      const { execute, state } = renderMutation(client);
      const error = new AggregatedError([]);

      (client.executeMutation as unknown as Mock).mockReturnValue(() => {
        throw error;
      });
      await expect(execute()).rejects.toBe(error);
      expect(state.error).toBe(error);
      expect(state.loading).toBe(false);
    });

    it('rejects when the signal is aborted', async () => {
      const { client } = createTestClient({ resolve: () => new Promise(() => {}) });
      const { result, dispose } = renderPrimitive(() => createMutation(LikeUser), client);
      cleanups.push(dispose);
      const [execute, state] = result.current;
      const controller = new AbortController();

      const promise = execute({ id: 'x' }, { signal: controller.signal });
      await Promise.resolve();
      expect(state.loading).toBe(true);

      controller.abort();
      await expect(promise).rejects.toThrow('Source completed without emitting any values');
      expect(state.loading).toBe(false);
      expect(state.error).toBeUndefined();
    });
  });

  it('sends a form as it was at the call if the app resets it right after', async () => {
    const bodies: string[] = [];
    const client = createClient({
      schema,
      scalars,
      exchanges: [
        httpExchange({
          url: 'http://localhost/graphql',
          headers: () => Promise.resolve({}),
          fetch: (_url, init) => {
            bodies.push(init!.body as string);
            return Promise.resolve(Response.json({ data: { likeUser: { __typename: 'User', id: 'x', likes: 1 } } }));
          },
        }),
      ],
    });
    const SaveUser = { ...LikeUser, variableDefs: [{ name: 'form', type: 'UserForm' }] } as Artifact as Artifact<
      'mutation',
      'SaveUser',
      unknown,
      { form: { name: string } }
    >;
    const { result, dispose } = renderPrimitive(() => createMutation(SaveUser), client as Client);
    const [store, setStore] = createStore({ form: { name: 'typed' } });
    const [execute] = result.current;

    const nested = execute({ form: store.form });
    const whole = execute(store);
    setStore((state) => {
      state.form.name = '';
    });
    await Promise.all([nested, whole]);

    const variables = { form: { name: 'typed' } };
    expect(bodies.map((body) => (JSON.parse(body) as { variables: unknown }).variables)).toEqual([
      variables,
      variables,
    ]);
    dispose();
  });

  describe('with a cache', () => {
    /** Renders a user and a mutation of it, whose answers wait for the test. */
    const renderUser = async (createExchanges = (http: Exchange): Exchange[] => [cacheExchange(), http]) => {
      const root = document.createElement('div');
      const answers: ((likes: number) => Promise<void>)[] = [];
      const { client } = createTestClient({
        exchanges: createExchanges,
        resolve: (operation) => {
          if (operation.artifact.kind === 'query') return answerUser(operation, { likes: 1 });
          const answer = Promise.withResolvers<OperationResult>();
          answers.push(async (likes) => {
            answer.resolve(answerUser(operation, { likes }));
            await tick();
          });
          return answer.promise;
        },
      });
      let mutation: Mutation<typeof LikeUser> | undefined;

      const Host = () => {
        const query = createQuery(GetUser, () => ({ id: 'x' }));
        mutation = createMutation(LikeUser);
        const [, state] = mutation;
        return <p>{`${state.loading ? 'loading' : 'idle'}, likes: ${query.data.user?.likes}`}</p>;
      };

      cleanups.push(
        render(
          () => (
            <ClientProvider client={client}>
              <Loading fallback="waiting">
                <Host />
              </Loading>
            </ClientProvider>
          ),
          root,
        ),
      );
      await tick();

      return { execute: mutation![0], answers, screen: () => root.textContent };
    };

    const likeOptimistically: MutationOptions<typeof LikeUser> = {
      metadata: { cache: { optimisticResponse: { likeUser: { __typename: 'User', id: 'x', likes: 100 } } } },
    };

    it('shows an optimistic response at once, then the result', async () => {
      const { execute, answers, screen } = await renderUser();
      expect(screen()).toBe('idle, likes: 1');

      const promise = execute({ id: 'x' }, likeOptimistically);
      await tick();
      expect(screen()).toBe('loading, likes: 100');

      await answers[0]!(2);
      await promise;
      expect(screen()).toBe('idle, likes: 2');
    });

    it('shows the optimistic response of the call if the app changes its store before an exchange has read it', async () => {
      /** Passes operations on later, such as one that waits for a token. */
      const wait: Exchange = ({ forward }) => ({
        name: 'wait',
        io: (ops$) =>
          pipe(
            ops$,
            mergeMap((operation) => fromPromise(tick().then(() => operation))),
            forward,
          ),
      });
      const { execute, answers, screen } = await renderUser((http) => [wait, cacheExchange(), http]);
      await tick();
      const [draft, setDraft] = createStore({ likeUser: { __typename: 'User' as const, id: 'x', likes: 100 } });

      const promise = execute({ id: 'x' }, { metadata: { cache: { optimisticResponse: draft } } });
      setDraft((state) => {
        state.likeUser.likes = 0;
      });
      await tick();
      await tick();
      expect(screen()).toBe('loading, likes: 100');

      await answers[0]!(2);
      await promise;
    });

    it('shows an optimistic response at once inside a user action, then the result while the action goes on', async () => {
      const { execute, answers, screen } = await renderUser();
      const rest = Promise.withResolvers<void>();

      const save = action(function* () {
        yield execute({ id: 'x' }, likeOptimistically);
        yield rest.promise;
      })();
      await tick();
      expect(screen()).toBe('loading, likes: 100');

      await answers[0]!(2);
      expect(screen()).toBe('idle, likes: 2');

      rest.resolve();
      await save;
      await tick();
      expect(screen()).toBe('idle, likes: 2');
    });

    it('stops loading while a query that depends on the result is still loading', async () => {
      const root = document.createElement('div');
      const next = Promise.withResolvers<void>();
      const { client } = createTestClient({
        resolve: (operation) =>
          (operation.variables as { id: string }).id === 'next'
            ? next.promise.then(() => answerUser(operation))
            : answerUser(operation),
      });
      let mutation: Mutation<typeof LikeUser> | undefined;

      const Host = () => {
        mutation = createMutation(LikeUser);
        const [, state] = mutation;
        const query = createQuery(GetUser, () => ({ id: state.data ? 'next' : 'x' }));
        return (
          <>
            <b>{state.loading ? 'loading' : 'idle'}</b>
            <p>{`likes: ${state.data?.likeUser.likes}`}</p>
            <i>{query.data.user?.id}</i>
          </>
        );
      };

      cleanups.push(
        render(
          () => (
            <ClientProvider client={client}>
              <Loading fallback="waiting">
                <Host />
              </Loading>
            </ClientProvider>
          ),
          root,
        ),
      );
      await tick();

      const [execute, state] = mutation!;
      await execute({ id: 'x' });
      expect(state.data?.likeUser.likes).toBe(7);
      await tick();
      // Solid does not show a value next to what was derived from the previous one.
      const shown = () => [...root.children].map((element) => element.textContent);
      expect(shown()).toEqual(['idle', 'likes: undefined', 'x']);

      next.resolve();
      await tick();
      await tick();
      expect(shown()).toEqual(['idle', 'likes: 7', 'next']);
    });

    it('gives class scalars as they are', async () => {
      const PayUser: Artifact<'mutation', 'PayUser', { user: { id: string; balance: Money } }, { id: string }> = {
        kind: 'mutation',
        name: 'PayUser',
        body: 'mutation PayUser($id: ID!) { user(id: $id) { __typename id name likes balance } }',
        selections: GetUser.selections,
        variableDefs: GetUser.variableDefs,
      };
      const { client } = createTestClient({
        resolve: (operation) => ({
          operation,
          data: { user: { __typename: 'User', id: 'x', name: 'X', likes: 1, balance: 100 } },
        }),
      });
      const { result, dispose } = renderPrimitive(() => createMutation(PayUser), client);
      cleanups.push(dispose);
      const [execute, state] = result.current;

      const data = await execute({ id: 'x' });
      expect(data.user.balance.format()).toBe('100');
      expect(state.data).toBe(data);
      expect(state.data?.user.balance.format()).toBe('100');
    });
  });
});
