import {
  createMemo,
  createProjection,
  createRoot,
  from,
  getOwner,
  onCleanup,
  refresh,
  runWithOwner,
  untrack,
  until,
  type Accessor,
} from 'solid-js';
import { isServer } from '@solidjs/web';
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
  ExchangeError,
  acceptResult,
  applyPatchesImmutable,
  computeObserverKey,
  initObserverState,
  reduceObserverResult,
  trackInitialData,
} from '@mearie/core';
import { collect, filter, pipe, subscribe, take } from '@mearie/core/stream';
import { drainTransfer, openTransfer, readTransfer } from './cache-transfer.ts';
import { useClient } from './client-provider.ts';
import { createTag, isTag, itemKey, keepScalars, readTag, shouldThrow, type Emission, type Tag } from './emission.ts';

export type CreateQueryOptions<T extends Artifact<'query'> = Artifact<'query'>> = QueryOptions<T> & {
  skip?: boolean;
};

export type Query<T extends Artifact<'query'>, TData = DataOf<T>> = {
  readonly data: TData;
  readonly metadata: OperationResult['metadata'];
  /**
   * Requests the query again, whatever is in the cache. For the browser only: on the server it always rejects.
   * @returns A promise that resolves once the new result can be read from `data`, and rejects with an `AggregatedError`
   * if there was none. It may be ignored. It also resolves when the component is gone.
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

/** With `cache-only`, the cache answers `null` when it does not have the data, which is not a valid result. */
const rejectCacheMiss = (result: OperationResult): OperationResult =>
  result.data === null && !result.errors?.length
    ? { ...result, errors: [new ExchangeError('Query data not found in cache', { exchangeName: 'cache' })] }
    : result;

/**
 * Tells whether a result holds an answer. The others are updates to an earlier one. Behind `dedupExchange`, a query also
 * receives those that are meant for another component with the same query.
 */
const isAnswer = (result: OperationResult): boolean => result.data !== undefined || !!result.errors?.length;

/** The options that send a request, whatever is in the cache and whatever `dedupExchange` is waiting for. */
const toRequestOptions = <T extends Artifact<'query'>>(options: QueryOptions<T> | undefined): QueryOptions<T> => ({
  ...options,
  metadata: { ...options?.metadata, dedup: { skip: true } } as QueryOptions<T>['metadata'],
  fetchPolicy: 'network-only',
});

/** Tells whether a result answers such a request, and not a query of another component or an older one. */
const isRequestAnswer = (result: OperationResult): boolean =>
  isAnswer(result) && result.operation.metadata.dedup?.skip === true;

/** The options that read the answer to such a request from the cache, without another request. */
const toFollowOptions = <T extends Artifact<'query'>>(options: QueryOptions<T> | undefined): QueryOptions<T> => ({
  ...options,
  fetchPolicy: getFetchPolicy(options) === 'cache-only' ? 'cache-only' : 'cache-first',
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
      const current = variables?.();
      return { key: computeObserverKey(query, current), variables: current };
    },
    { equals: (a, b) => a.key === b.key },
  );
  const skip = createMemo(() => options?.()?.skip ?? false);
  const fetchPolicy = createMemo(() => options?.()?.fetchPolicy);

  const readOptions = () => untrack(() => options?.());

  const readInitialData = (key: string): Emission<Data> | undefined => {
    const data = untrack(() => options?.()?.initialData);
    return data === undefined ? undefined : { key, data, error: undefined, metadata: undefined };
  };

  let hydrated: { tag: Tag; emission: Emission<Data> | undefined } | undefined;

  /** Finds the emission behind a value of the `result` memo, or `undefined` if the browser did not get its data. */
  const toEmission = (value: Emission<Data> | Tag): Emission<Data> | undefined => {
    if (!isTag(value)) return value;

    const emission = readTag<Data>(value);
    if (emission) return emission;

    if (hydrated?.tag !== value) {
      hydrated = { tag: value, emission: value.from === 'initial' ? readInitialData(value.key) : readCached(value) };
    }

    return hydrated.emission;
  };

  const readCached = (tag: Tag): Emission<Data> | undefined => {
    drainTransfer(client);

    const { key, variables: current } = untrack(request);
    const received = tag.key === key ? readTransfer(client, query, current) : undefined;
    return received && reduceObserverResult<Data>(initObserverState(), key, received).emission;
  };

  const isSubscribedToCache = (current: CreateQueryOptions<T> | undefined): boolean =>
    client.maybeExtension('cache') !== undefined && getFetchPolicy(current) !== 'network-only';

  /** Tells whether the error the server rendered is the final answer, as the policy asks for no request after it. */
  const keepsError = (value: Emission<Data> | Tag, current: CreateQueryOptions<T> | undefined): value is Tag =>
    isTag(value) &&
    value.from === 'error' &&
    isSubscribedToCache(current) &&
    getFetchPolicy(current) !== 'cache-and-network';

  let lastInitialData: InitialDataRef | undefined;

  /** The variables of the last run of `result`. Those on the screen may be older, as they wait for its data. */
  let latest: { key: string; variables: VariablesOf<T> | undefined } | undefined;

  /** The refetch that the next run of `result` is for, with the answer if it was requested before the run. */
  let refetching: { key: string; answer: OperationResult | undefined } | undefined;

  /** The first emission of the last run of `result` that holds an answer, or `undefined` until there is one. */
  let answered: Emission<Data> | undefined;

  /** The key of the data that the last run of `result` got from its subscription. */
  let followedKey: string | undefined;

  // While hydrating, Solid runs this once to find what it depends on, drops what it returns and uses the tag from the
  // server instead. So nothing may be requested before the source is subscribed to. Solid runs it again once the page
  // is hydrated, with the tag as `previous`, and that run subscribes.
  const result = createMemo<Emission<Data> | Tag>((previous) => {
    const { key, variables: current } = request();
    const isSkipped = skip();
    void fetchPolicy();
    const currentOptions = readOptions();
    const isSameKey = previous?.key === key;

    const refetch = refetching?.key === key ? refetching : undefined;
    const wasFollowing = followedKey === key;
    refetching = undefined;
    answered = undefined;
    followedKey = undefined;
    latest = { key, variables: current };

    // A request that fails must not take away the data that is already shown for the same variables.
    const shown = isSameKey ? toEmission(previous) : readInitialData(key);
    if (!isSameKey && shown) lastInitialData = trackInitialData(lastInitialData, key, shown.data);

    // Waiting for data that nothing asks for would hold back every update made together with this one.
    if (isSkipped && !refetch) {
      answered = shown?.data === undefined ? { key, data: undefined, error: undefined, metadata: undefined } : shown;
      return answered;
    }

    if (!refetch && isSameKey && keepsError(previous, currentOptions)) {
      answered = shown;
      return previous;
    }

    const policy = getFetchPolicy(currentOptions);
    const isRequest = refetch !== undefined && refetch.answer === undefined;
    const toOptions = isRequest ? toRequestOptions : toFollowOptions;
    const executeOptions = refetch ? toOptions(currentOptions) : currentOptions;
    const owner = getOwner();

    return from<Emission<Data> | Tag>((next) => {
      let state = initObserverState<Data>();
      if (shown) state = acceptResult(state, shown);

      // The data stays readable while it is requested again, and does not hold back other updates.
      if (shown && (refetch || !isSameKey)) {
        // The browser asks for the result once it is hydrated.
        if (isServer) {
          next(createTag(shown, 'initial'));
          return () => {};
        }
        next(shown);
      }

      const send = isServer ? runWithOwner(owner, () => openTransfer(client)) : undefined;

      const accept = (operationResult: OperationResult): void => {
        const hasAnswer = isAnswer(operationResult);
        if (!hasAnswer && state.emission?.data === undefined) return;

        state = reduceObserverResult(state, key, operationResult, { applyPatches: applyPatchesImmutable });
        const emission = state.emission!;
        if (isRequest ? isRequestAnswer(operationResult) : hasAnswer) answered ??= emission;

        if (!isServer) {
          next(emission);
          return;
        }

        // The browser reads the cache as soon as it gets the tag, so the cache has to be on its way first.
        send?.();
        next(createTag(emission, emission.error ? 'error' : client.maybeExtension('cache') ? 'cache' : 'data'));
      };

      // A failure is not in the cache, so it is passed on from here. The cache is followed again only if it has data, as
      // a query without data would send another request.
      if (refetch?.answer?.errors?.length) {
        accept(refetch.answer);
        if (!wasFollowing) return () => {};
      }

      const unsubscribe = untrack(() =>
        pipe(
          // @ts-expect-error - conditional signature makes this hard to type correctly
          client.executeQuery(query, current, executeOptions),
          subscribe({
            next: (operationResult: OperationResult) => {
              const received = policy === 'cache-only' ? rejectCacheMiss(operationResult) : operationResult;
              if (!received.errors?.length) followedKey = key;
              accept(received);
            },
          }),
        ),
      );

      return () => {
        unsubscribe();
        send?.();
      };
    });
  });

  const store = createProjection<{ data: Data }>(
    () => {
      const emission = toEmission(result());

      // The browser did not get what the server rendered. The run of `result` after hydration asks for it.
      if (!emission) return new Promise<never>(() => {});

      if (shouldThrow(emission)) throw emission.error!;
      keepScalars(emission.data);
      return { data: emission.data! };
    },
    {} as { data: Data },
    { key: itemKey },
  );

  const disposal = new AbortController();
  onCleanup(() => disposal.abort());

  // What `refetch` creates may not shift the hydration ids of what the component creates after it.
  const refetchOwner = createRoot(() => getOwner());

  const sendRefetch = async (): Promise<void> => {
    const signal = readOptions()?.signal;
    signal?.throwIfAborted();

    let isAsked = false;
    // Solid would wait forever for a memo that is gone, or for a request that was aborted.
    const abort = signal ? AbortSignal.any([disposal.signal, signal]) : disposal.signal;
    const waitFor = <V>(read: () => V) => {
      const value = runWithOwner(refetchOwner, () => until(read, { signal: abort }));
      value.catch(() => {});
      return value;
    };

    // Within an action, only a reader that was created in it sees the data before the action ends, and the action may
    // wait for this very promise. So these have to be created here, before anything is awaited. Solid does not track
    // the two variables. That works because `answered` changes only together with `result`, which it does track.
    const answer = waitFor(() => {
      result();
      return isAsked && answered;
    });
    const hasVariables = latest ? undefined : waitFor(request);

    // Variables that were set right before take effect in a microtask, unless they are still loading themselves.
    await hasVariables;

    const { key, variables: current } = latest!;
    const currentOptions = readOptions();

    // A query that reads the cache subscribes to it again, as `dedupExchange` stops passing updates to a query once the
    // same query is sent again. Until then, it stays subscribed as it is.
    // `answer` ends the wait when the component is gone or the signal is aborted. It cannot resolve before `isAsked`.
    const received = isSubscribedToCache(currentOptions)
      ? await Promise.race([
          pipe(
            // @ts-expect-error - conditional signature makes this hard to type correctly
            client.executeQuery(query, current, toRequestOptions(currentOptions)),
            filter(isRequestAnswer),
            take(1),
            collect,
          ),
          answer as Promise<never>,
        ])
      : undefined;
    if (latest!.key !== key) return;

    refetching = { key, answer: received };
    isAsked = true;
    void refresh(result);

    const { key: answeredKey, error } = await answer;
    if (error && answeredKey === key) throw error;
  };

  return {
    get data() {
      return store.data;
    },
    get metadata() {
      return toEmission(result())?.metadata;
    },
    refetch: () => {
      if (disposal.signal.aborted) return Promise.resolve();

      const promise = sendRefetch().catch((error: unknown) => {
        if (disposal.signal.aborted) return;
        // The request may end before `answer` rejects with the reason.
        readOptions()?.signal?.throwIfAborted();
        throw error;
      });
      promise.catch(() => {});
      return promise;
    },
  };
}) as unknown as CreateQueryFn;
