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
import { pipe, subscribe } from '@mearie/core/stream';
import { drainTransfer, openTransfer, readTransfer } from './cache-transfer.ts';
import { useClient } from './client-provider.ts';
import {
  createTag,
  isRequiredViolation,
  isTag,
  itemKey,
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

  /** What `refetch` has received, for the run of `result` that it asks for. */
  let refetched: Emission<Data> | undefined;

  // While hydrating, Solid runs this once to find what it depends on, drops what it returns and uses the tag from the
  // server instead. So nothing may be requested before the source is subscribed to. Solid runs it again once the page
  // is hydrated, with the tag as `previous`, and that run subscribes.
  const result = createMemo<Emission<Data> | Tag>((previous) => {
    const { key, variables: current } = request();
    const isSkipped = skip();
    void fetchPolicy();
    const currentOptions = readOptions();
    const isSameKey = previous?.key === key;

    const answer = refetched?.key === key ? refetched : undefined;
    refetched = undefined;
    latest = { key, variables: current };

    // A request that fails must not take away the data that is already shown for the same variables.
    const shown = isSameKey ? toEmission(previous) : readInitialData(key);
    if (!isSameKey && shown) lastInitialData = trackInitialData(lastInitialData, key, shown.data);

    // Waiting for data that nothing asks for would hold back every update made together with this one.
    if (isSkipped && !answer) {
      return shown?.data === undefined ? { key, data: undefined, error: undefined, metadata: undefined } : shown;
    }

    if (!answer && isSameKey && keepsError(previous, currentOptions)) return previous;

    const policy = getFetchPolicy(currentOptions);
    if (answer && !isSubscribedToCache(currentOptions)) return answer;

    // The cache holds what `refetch` has received, so subscribing to it again takes no other request.
    const executeOptions = answer
      ? { ...currentOptions, fetchPolicy: policy === 'cache-only' ? policy : ('cache-first' as const) }
      : currentOptions;
    const owner = getOwner();

    return from<Emission<Data> | Tag>((next) => {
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

      const unsubscribe = untrack(() =>
        pipe(
          // @ts-expect-error - conditional signature makes this hard to type correctly
          client.executeQuery(query, current, executeOptions),
          subscribe({
            next: (operationResult: OperationResult) => {
              const received = policy === 'cache-only' ? rejectCacheMiss(operationResult) : operationResult;
              state = reduceObserverResult(state, key, received, { applyPatches: applyPatchesImmutable });

              const emission = state.emission!;
              if (!isServer) {
                next(emission);
                return;
              }

              // The browser reads the cache as soon as it gets the tag, so the cache has to be on its way first.
              send?.();
              next(createTag(emission, emission.error ? 'error' : client.maybeExtension('cache') ? 'cache' : 'data'));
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
      return { data: emission.data! };
    },
    {} as { data: Data },
    { key: itemKey },
  );

  const disposal = Promise.withResolvers<void>();
  let isDisposed = false;
  onCleanup(() => {
    isDisposed = true;
    disposal.resolve();
  });

  // What `refetch` creates may not shift the hydration ids of what the component creates after it.
  const refetchOwner = createRoot(() => getOwner());

  const sendRefetch = async (): Promise<void> => {
    let isAsked = false;
    const waiting = new AbortController();
    const waitFor = (isDone: () => unknown): Promise<unknown> => {
      const done = runWithOwner(refetchOwner, () => until(isDone, { signal: waiting.signal }));
      // Solid would wait forever for a memo that is gone.
      const settled = Promise.race([done, disposal.promise]);
      settled.catch(() => {});
      return settled;
    };

    // Within an action, only a reader that was created in it sees the data before the action ends, and the action may
    // wait for this very promise. So these have to be created here, before anything is awaited.
    const isReadable = waitFor(() => {
      result();
      return isAsked && refetched === undefined;
    });
    const hasVariables = latest ? undefined : waitFor(request);

    // Variables that were set right before take effect in a microtask, unless they are still loading themselves.
    await hasVariables;
    if (isDisposed) return;

    const { key, variables: current } = latest!;
    const currentOptions = readOptions();

    const answer = await client
      // @ts-expect-error - conditional signature makes this hard to type correctly
      .query(query, current, { ...currentOptions, fetchPolicy: 'network-only' })
      .then(
        (data: Data) => ({ data, error: undefined }),
        (error: unknown) => ({ data: undefined, error }),
      );

    // A failed request leaves the screen as it is. A violation of `@required` does not, and a query that is
    // subscribed to the cache has learned of it from there.
    const isShown =
      answer.error === undefined || (isRequiredViolation(answer.error) && !isSubscribedToCache(currentOptions));

    if (isShown && !isDisposed && latest!.key === key) {
      refetched = { key, metadata: undefined, ...answer } as Emission<Data>;
      isAsked = true;
      void refresh(result);
      await isReadable;
    }
    waiting.abort();

    if (answer.error !== undefined) throw answer.error as Error;
  };

  return {
    get data() {
      return store.data;
    },
    get metadata() {
      return toEmission(result())?.metadata;
    },
    refetch: () => {
      const promise = sendRefetch();
      promise.catch(() => {});
      return promise;
    },
  };
}) as unknown as CreateQueryFn;
