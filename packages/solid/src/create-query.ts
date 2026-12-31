import {
  createMemo,
  createProjection,
  createRoot,
  createSignal,
  from,
  getOwner,
  isHydrating,
  latest,
  onCleanup,
  onHydrationEnd,
  refresh,
  runWithOwner,
  untrack,
  until,
  type Accessor,
} from 'solid-js';
import { isServer, takeHydrationValue } from '@solidjs/web';
import type {
  Artifact,
  DataOf,
  FetchPolicy,
  InitialDataRef,
  OperationResult,
  QueryOptions,
  VariablesOf,
} from '@mearie/core';
import {
  AggregatedError,
  ExchangeError,
  acceptInitialData,
  acceptResult,
  applyPatchesImmutable,
  computeObserverKey,
  initObserverState,
  isExchangeError,
  reduceObserverResult,
  trackInitialData,
} from '@mearie/core';
import { pipe, subscribe, type Source } from '@mearie/core/stream';
import { drainTransfer, openTransfer, readTransfer } from './cache-transfer.ts';
import { useClient } from './client-provider.ts';
import { takeFirst, type Run } from './server-source.ts';
import {
  copyPlain,
  createTag,
  isTag,
  itemKey,
  keepScalars,
  readTag,
  shouldThrow,
  type Emission,
  type Tag,
} from './emission.ts';

export type CreateQueryOptions<T extends Artifact<'query'> = Artifact<'query'>> = QueryOptions<T> & {
  skip?: boolean;
};

export type Query<T extends Artifact<'query'>, TData = DataOf<T>> = {
  readonly data: TData;
  readonly metadata: OperationResult['metadata'];
  /**
   * Requests the query again, whatever is in the cache. For the browser only: on the server it always rejects.
   * @returns A promise that resolves once the new result can be read from `data`, and rejects with an `AggregatedError`
   * if there was none. If the `signal` of the options is aborted, it rejects with the reason of that, which is an
   * `AbortError` by default. It may be ignored. It also resolves when the component is gone.
   */
  refetch: () => Promise<void>;
};

type QueryArguments<T extends Artifact<'query'>, TOptions> =
  VariablesOf<T> extends Record<string, never>
    ? [variables?: undefined, options?: Accessor<TOptions>]
    : [variables: Accessor<VariablesOf<T>>, options?: Accessor<TOptions>];

type CreateQueryFn = {
  <T extends Artifact<'query'>>(
    query: T,
    variables: Accessor<VariablesOf<T>> | undefined,
    options: Accessor<CreateQueryOptions<T> & { initialData: DataOf<T> }>,
  ): Query<T>;
  // `skip?: undefined` turns down every type that may hold a `skip`, so that those get to the last overload.
  <T extends Artifact<'query'>>(
    query: T,
    ...[variables, options]: QueryArguments<T, QueryOptions<T> & { skip?: undefined }>
  ): Query<T>;
  <T extends Artifact<'query'>>(
    query: T,
    ...[variables, options]: QueryArguments<T, CreateQueryOptions<T>>
  ): Query<T, DataOf<T> | undefined>;
};

const getFetchPolicy = (options: QueryOptions | undefined): FetchPolicy | undefined =>
  options?.fetchPolicy ?? options?.metadata?.cache?.fetchPolicy;

/** With `cache-only`, the cache answers `null` while it does not have the data, which is not a valid result. */
const isCacheMiss = (result: OperationResult): boolean => result.data === null && !result.errors?.length;

/** The options for an operation of a refetch, which may not share the request of another component. */
const toOwnOptions = <T extends Artifact<'query'>>(
  options: QueryOptions<T> | undefined,
  fetchPolicy: FetchPolicy,
): QueryOptions<T> => ({
  ...options,
  metadata: { ...options?.metadata, dedup: { skip: true } } as QueryOptions<T>['metadata'],
  fetchPolicy,
});

export const createQuery: CreateQueryFn = (<T extends Artifact<'query'>>(
  query: T,
  variables?: Accessor<VariablesOf<T>>,
  options?: Accessor<CreateQueryOptions<T>>,
): Query<T> => {
  type Data = DataOf<T>;

  const client = useClient();
  drainTransfer(client);

  // These are gated by equality, so that neither a new object with the same variables nor anything else the options
  // read executes the query again.
  const request = createMemo(
    () => {
      const current = copyPlain(variables?.());
      return { key: computeObserverKey(query, current), variables: current };
    },
    { equals: (a, b) => a.key === b.key },
  );
  const skip = createMemo(() => options?.()?.skip ?? false);
  const fetchPolicy = createMemo(() => options?.()?.fetchPolicy);

  const readOptions = () =>
    untrack(() => {
      const current = options?.();
      return current && { ...current, metadata: copyPlain(current.metadata) };
    });

  const readInitialData = (key: string): Emission<Data> | undefined => {
    const data = untrack(() => options?.()?.initialData);
    return data === undefined ? undefined : { key, data, error: undefined, metadata: undefined };
  };

  /**
   * Finds the emission behind a value of the `result` memo, or `undefined` if the browser did not get its data, or if the
   * cache was cleared.
   */
  const toEmission = (value: Emission<Data> | Tag): Emission<Data> | undefined => {
    if (isTag(value)) {
      return readTag(value, (tag) => (tag.from === 'initial' ? readInitialData(tag.key) : readCached(tag)));
    }
    return value.isCleared ? undefined : value;
  };

  const readCached = (tag: Tag): Emission<Data> | undefined => {
    drainTransfer(client);

    const { key, variables: current } = untrack(request);
    const received = tag.key === key ? readTransfer(client, query, current) : undefined;
    return received && reduceObserverResult<Data>(initObserverState(), key, received).emission;
  };

  const isSubscribedToCache = (current: CreateQueryOptions<T> | undefined): boolean =>
    client.maybeExtension('cache') !== undefined && getFetchPolicy(current) !== 'network-only';

  /**
   * Tells whether the error the server rendered is the final answer, as the policy asks for no request after it. With
   * `cache-only`, there is none either, but the cache of the browser may have the data, or get it later.
   */
  const keepsError = (value: Emission<Data> | Tag, current: CreateQueryOptions<T> | undefined): value is Tag =>
    isTag(value) &&
    value.from === 'error' &&
    isSubscribedToCache(current) &&
    getFetchPolicy(current) !== 'cache-and-network' &&
    getFetchPolicy(current) !== 'cache-only';

  let lastInitialData: InitialDataRef | undefined;

  const execute = (
    current: VariablesOf<T> | undefined,
    executeOptions: QueryOptions<T> | undefined,
  ): Source<OperationResult> =>
    // @ts-expect-error - conditional signature makes this hard to type correctly
    client.executeQuery(query, current, executeOptions);

  /** The answer of a refetch that `result` has yet to show, and the source that it came from. */
  let refetched: { key: string; answer: OperationResult; source: Source<OperationResult> } | undefined;

  /** The key of the first run, which is the one that the server has rendered. */
  let servedKey: string | undefined;

  let isHydrated = false;
  if (isHydrating()) {
    onHydrationEnd(() => {
      isHydrated = true;
    });
  }

  /**
   * Takes the tag that the server has yet to send. Solid ends hydration once no `<Loading>` waits, and then runs
   * `result` for real, even if the server is still loading a query that nothing on the page reads.
   */
  const takeServed = (): Promise<Tag | null> | undefined => {
    // Solid keeps the value of a memo under the id of that memo.
    const served = takeHydrationValue<Tag | null>(getOwner()!.id!);
    if (served?.status === 'pending') return served.promise;
    return served?.status === 'resolved' ? Promise.resolve(served.value) : undefined;
  };

  // While hydrating, Solid runs this once to find what it depends on, drops what it returns and uses the tag from the
  // server instead. So nothing may be requested before the source is subscribed to. Solid runs it again once the page
  // is hydrated, with the tag as `previous`, and that run subscribes.
  const result = createMemo<Emission<Data> | Tag>((previous) => {
    const { key, variables: current } = request();
    const isSkipped = skip();
    void fetchPolicy();
    const currentOptions = readOptions();
    const isSameKey = previous?.key === key;
    servedKey ??= key;

    if (refetched?.key !== key) refetched = undefined;
    const refetch = refetched;

    // A request that fails must not take away the data that is already shown for the same variables.
    const shown = isSameKey ? toEmission(previous) : readInitialData(key);
    if (!isSameKey && shown) lastInitialData = trackInitialData(lastInitialData, key, shown.data);

    // Waiting for data that nothing asks for would hold back every update made together with this one.
    if (isSkipped && !refetch) {
      return shown?.data === undefined ? { key, data: undefined, error: undefined, metadata: undefined } : shown;
    }

    if (!refetch && isSameKey && keepsError(previous, currentOptions)) return previous;

    const policy = getFetchPolicy(currentOptions);
    const owner = getOwner();
    const served = isHydrated && !previous && !refetch && key === servedKey ? takeServed() : undefined;

    const run: Run<Emission<Data> | Tag> = (next, fail) => {
      let state = initObserverState<Data>();
      if (shown) state = acceptResult(state, shown);

      if (shown && !isSameKey) {
        // The browser asks for the result once it is hydrated.
        if (isServer) {
          next(createTag(shown, 'initial'));
          return () => {};
        }
        next(shown);
      }

      const send = isServer ? runWithOwner(owner, () => openTransfer(client)) : undefined;

      const accept = (operationResult: OperationResult): void => {
        // Not earlier, as another change may run this memo again before there is a result.
        if (refetched === refetch) refetched = undefined;

        state = reduceObserverResult(state, key, operationResult, {
          applyPatches: applyPatchesImmutable,
          // A copy, as Solid goes on showing the newer data if a store gets an object that it had before.
          initialData: () => copyPlain(currentOptions?.initialData),
        });
        const emission: Emission<Data> = state.emission ?? {
          key,
          data: undefined,
          error: undefined,
          metadata: undefined,
          isCleared: true,
        };

        if (!isServer) {
          next(emission);
          return;
        }

        // The browser reads the cache as soon as it gets the tag, so the cache has to be on its way first.
        send?.();
        next(createTag(emission, emission.error ? 'error' : client.maybeExtension('cache') ? 'cache' : 'data'));
      };

      let unsubscribe: (() => void) | undefined;
      let isClosed = false;

      const start = (): void => {
        if (isClosed) return;

        let source = refetch?.source ?? execute(current, currentOptions);
        if (refetch && isSubscribedToCache(currentOptions)) {
          // The cache has the answer, too, and tells about its updates.
          source = execute(
            current,
            toOwnOptions(currentOptions, policy === 'cache-only' ? 'cache-only' : 'cache-first'),
          );
        } else if (refetch) {
          accept(refetch.answer);
        }

        unsubscribe = pipe(
          source,
          subscribe({
            next: (operationResult) => {
              if (policy !== 'cache-only' || !isCacheMiss(operationResult)) {
                accept(operationResult);
                return;
              }

              // What the cache gave before is wrong by now, such as an optimistic response whose mutation has failed.
              state = initObserverState();
              const initialData = currentOptions?.initialData;
              // A copy, as Solid goes on showing the newer data if a store gets an object that it had before.
              if (initialData !== undefined) state = acceptInitialData(state, key, copyPlain(initialData));
              const error = new ExchangeError('Query data not found in cache', { exchangeName: 'cache' });
              accept({ ...operationResult, errors: [error] });
            },
          }),
        );
      };

      if (served) {
        // It is rejected when the response is cut off.
        served
          .then((tag) => {
            if (tag?.key === key) {
              const emission = toEmission(tag);
              if (emission) state = acceptResult(state, emission);
              next(tag);
              if (keepsError(tag, currentOptions)) return;
            }
            start();
          }, start)
          .catch(fail);
      } else {
        // Solid tracks what is read in here, and an exchange may read signals, such as a token for the headers.
        untrack(start);
      }

      return () => {
        isClosed = true;
        unsubscribe?.();
        send?.();
      };
    };

    return isServer ? takeFirst(run) : from(run);
  });

  const store = createProjection<{ data: Data; failure?: () => never }>(
    (draft) => {
      const emission = toEmission(result());

      // The browser did not get what the server rendered, and the run of `result` after hydration asks for it. Or the
      // cache was cleared, and has sent a new request.
      if (!emission) return new Promise<never>(() => {});

      if (shouldThrow(emission)) {
        // Solid drops an error once something its computation depends on has loaded again and turns out the same, and does
        // not run the computation again then (solidjs/solid#5833). This memo depends on nothing, so it keeps the error.
        draft.failure = createMemo((): never => {
          throw emission.error!;
        });
        // The memo alone is not enough. What reads the data depends on the variables, too, through this store, and so
        // loses the error in the same way. If the store has failed as well, it runs again after that, and finds the memo.
        throw emission.error!;
      }

      keepScalars(emission.data);
      return { data: emission.data! };
    },
    {} as { data: Data },
    { key: itemKey },
  );

  // If the store fails while a computation reads it for the first time, Solid does not subscribe that computation to it,
  // and it keeps the error forever, as a condition directly in `<Errored>` would (solidjs/solid#5836). This memo is
  // there before the store fails, so it hears of the recovery, and whatever reads the data depends on it instead.
  const data = createMemo(() => {
    if (isServer) {
      // Not from the store. If Solid drops a component whose store waits, and creates it again, the new one gets the
      // same store, which then waits forever.
      const emission = toEmission(result())!;
      if (shouldThrow(emission)) throw emission.error!;
      return emission.data!;
    }

    // The store alone is not enough, as it loses its error (solidjs/solid#5833).
    store.failure?.();
    return store.data;
  });

  const disposal = new AbortController();
  onCleanup(() => disposal.abort());

  // What `refetch` creates may not shift the hydration ids of what the component creates after it.
  const refetchOwner = createRoot(() => getOwner());

  const sendRefetch = async (): Promise<void> => {
    const signal = readOptions()?.signal;
    const abort = signal ? AbortSignal.any([disposal.signal, signal]) : disposal.signal;
    const waitFor = <V>(read: () => V) => {
      const value = runWithOwner(refetchOwner, () => until(read, { signal: abort }));
      value.catch(() => {});
      return value;
    };
    let unsubscribe: (() => void) | undefined;

    // Within an action, only a reader that was created in it sees the data before the action ends, and the action may
    // wait for this very promise. So both are created here, before anything is awaited.
    const [step, setStep] = createSignal<'request' | 'result' | 'end'>('request');
    const isReadable = waitFor(() => step() === 'end' || (step() === 'result' && (result(), true)));
    const hasVariables = waitFor(() => latest(request));

    try {
      // Variables that were set right before take effect in a microtask, even if their data is still loading. If the
      // variables themselves are loading, this waits for the first ones, but later on it goes on with the previous ones.
      await hasVariables;

      const { key, variables: current } = latest(request);
      const source = execute(current, toOwnOptions(latest(readOptions), 'network-only'));
      const answer = await Promise.race([
        new Promise<OperationResult>((resolve) => {
          unsubscribe = pipe(source, subscribe({ next: resolve }));
        }),
        // Ends the wait when the component is gone or the signal is aborted. It does not resolve before the next step.
        isReadable as Promise<never>,
      ]);

      const errors = answer.errors ?? [];
      // The response to a violation of `@required` is fine, so `result` has to show that.
      const isAnswer = errors.every((error) => isExchangeError(error, 'required'));

      if (isAnswer && latest(request).key === key) {
        refetched = { key, answer, source };
        setStep('result');
        void refresh(result);
        await isReadable;
      }

      if (errors.length > 0) throw new AggregatedError(errors);
    } finally {
      setStep('end');
      unsubscribe?.();
    }
  };

  return {
    get data() {
      return data();
    },
    get metadata() {
      return toEmission(result())?.metadata;
    },
    refetch: () => {
      if (disposal.signal.aborted) return Promise.resolve();

      const promise = sendRefetch().catch((error: unknown) => {
        if (disposal.signal.aborted) return;
        throw error;
      });
      promise.catch(() => {});
      return promise;
    },
  };
}) as unknown as CreateQueryFn;
