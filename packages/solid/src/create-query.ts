import { createMemo, createProjection, from, getOwner, runWithOwner, untrack, type Accessor } from 'solid-js';
import { isServer } from '@solidjs/web';
import type { Artifact, DataOf, OperationResult, QueryOptions, VariablesOf } from '@mearie/core';
import {
  acceptResult,
  applyPatchesImmutable,
  computeObserverKey,
  initObserverState,
  reduceObserverResult,
} from '@mearie/core';
import { pipe, subscribe } from '@mearie/core/stream';
import { drainTransfer, openTransfer, readTransfer } from './cache-transfer.ts';
import { useClient } from './client-provider.ts';
import { createTag, isTag, itemKey, readTag, shouldThrow, type Emission, type Tag } from './emission.ts';

export type CreateQueryOptions<T extends Artifact<'query'> = Artifact<'query'>> = QueryOptions<T>;

export type Query<T extends Artifact<'query'>> = {
  readonly data: DataOf<T>;
  readonly metadata: OperationResult['metadata'];
};

type CreateQueryFn = <T extends Artifact<'query'>>(
  query: T,
  ...[variables, options]: VariablesOf<T> extends Record<string, never>
    ? [undefined?, Accessor<CreateQueryOptions<T>>?]
    : [Accessor<VariablesOf<T>>, Accessor<CreateQueryOptions<T>>?]
) => Query<T>;

export const createQuery: CreateQueryFn = (<T extends Artifact<'query'>>(
  query: T,
  variables?: Accessor<VariablesOf<T>>,
  options?: Accessor<CreateQueryOptions<T>>,
): Query<T> => {
  type Data = DataOf<T>;

  const client = useClient();
  drainTransfer(client);

  // Both are gated by equality, so that neither a new object with the same variables nor anything else the options
  // read executes the query again.
  const request = createMemo(
    () => {
      const current = variables?.();
      return { key: computeObserverKey(query, current), variables: current };
    },
    { equals: (a, b) => a.key === b.key },
  );
  const fetchPolicy = createMemo(() => options?.()?.fetchPolicy);

  let hydrated: { tag: Tag; emission: Emission<Data> | undefined } | undefined;

  /** Finds the emission behind a value of the `result` memo, or `undefined` if the browser did not get its data. */
  const toEmission = (value: Emission<Data> | Tag): Emission<Data> | undefined => {
    if (!isTag(value)) return value;

    const emission = readTag<Data>(value);
    if (emission) return emission;

    if (hydrated?.tag !== value) {
      drainTransfer(client);

      const { key, variables: current } = untrack(request);
      const received = value.key === key ? readTransfer(client, query, current) : undefined;
      hydrated = {
        tag: value,
        emission: received && reduceObserverResult<Data>(initObserverState(), key, received).emission,
      };
    }

    return hydrated.emission;
  };

  /** Tells whether the error the server rendered is the final answer, as the policy asks for no request after it. */
  const keepsError = (value: Emission<Data> | Tag, current: CreateQueryOptions<T> | undefined): value is Tag => {
    if (!isTag(value) || value.from !== 'error' || !client.maybeExtension('cache')) return false;

    const policy = current?.fetchPolicy ?? current?.metadata?.cache?.fetchPolicy ?? 'cache-first';
    return policy === 'cache-first' || policy === 'cache-only';
  };

  // While hydrating, Solid runs this once to find what it depends on, drops what it returns and uses the tag from the
  // server instead. So nothing may be requested before the source is subscribed to. Solid runs it again once the page
  // is hydrated, with the tag as `previous`, and that run subscribes.
  const result = createMemo<Emission<Data> | Tag>((previous) => {
    const { key, variables: current } = request();
    void fetchPolicy();
    const currentOptions = untrack(() => options?.());

    if (previous?.key === key && keepsError(previous, currentOptions)) return previous;

    // A request that fails must not take away the data that is already shown for the same variables.
    const shown = previous?.key === key ? toEmission(previous) : undefined;
    const owner = getOwner();

    return from<Emission<Data> | Tag>((next) => {
      let state = initObserverState<Data>();
      if (shown) state = acceptResult(state, shown);

      const send = isServer ? runWithOwner(owner, () => openTransfer(client)) : undefined;

      const unsubscribe = untrack(() =>
        pipe(
          // @ts-expect-error - conditional signature makes this hard to type correctly
          client.executeQuery(query, current, currentOptions),
          subscribe({
            next: (operationResult: OperationResult) => {
              state = reduceObserverResult(state, key, operationResult, { applyPatches: applyPatchesImmutable });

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

  return {
    get data() {
      return store.data;
    },
    get metadata() {
      return toEmission(result())?.metadata;
    },
  };
}) as unknown as CreateQueryFn;
