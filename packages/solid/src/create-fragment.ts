import { createMemo, createProjection, createUniqueId, from, untrack, type Accessor } from 'solid-js';
import { isServer, markSafeError } from '@solidjs/web';
import type {
  Artifact,
  Client,
  DataOf,
  FragmentOptions,
  FragmentRefs,
  ObserverState,
  OperationResult,
} from '@mearie/core';
import {
  AggregatedError,
  acceptResult,
  applyPatchesImmutable,
  computeObserverKey,
  initObserverState,
  isExchangeError,
  readRefIdentity,
  reduceFragmentResult,
} from '@mearie/core';
import { pipe, subscribe } from '@mearie/core/stream';
import { blankInstances, getReplica, matchRendered, sendRendered } from './cache-transfer.ts';
import { useClient } from './client-provider.ts';
import { itemKey, keepScalars, shouldThrow, type Emission } from './emission.ts';

export type CreateFragmentOptions = FragmentOptions;

export type Fragment<T extends Artifact<'fragment'>> = {
  readonly data: DataOf<T>;
  readonly metadata: OperationResult['metadata'];
};

export type FragmentList<T extends Artifact<'fragment'>> = {
  readonly data: DataOf<T>[];
  readonly metadata: OperationResult['metadata'];
};

export type OptionalFragment<T extends Artifact<'fragment'>> = {
  readonly data: DataOf<T> | null;
  readonly metadata: OperationResult['metadata'];
};

type CreateFragmentFn = {
  <T extends Artifact<'fragment'>>(
    fragment: T,
    fragmentRef: Accessor<FragmentRefs<T['name']>[]>,
    options?: Accessor<CreateFragmentOptions>,
  ): FragmentList<T>;
  <T extends Artifact<'fragment'>>(
    fragment: T,
    fragmentRef: Accessor<FragmentRefs<T['name']>>,
    options?: Accessor<CreateFragmentOptions>,
  ): Fragment<T>;
  <T extends Artifact<'fragment'>>(
    fragment: T,
    fragmentRef: Accessor<FragmentRefs<T['name']> | null | undefined>,
    options?: Accessor<CreateFragmentOptions>,
  ): OptionalFragment<T>;
};

const reduceResult = (state: ObserverState<unknown>, key: string, result: OperationResult): ObserverState<unknown> => {
  const next = reduceFragmentResult(state, key, result, { applyPatches: applyPatchesImmutable });
  const violations = result.errors?.filter((item) => isExchangeError(item, 'required')) ?? [];
  if (violations.length === 0) return next;

  // Core leaves all errors of a fragment out. Only these are passed on, as Solid writes what is marked as safe into the
  // page with all its details, and replaces any other error with a generic one in production.
  const error = markSafeError(new AggregatedError(violations));
  // A violation never comes before the first data.
  return { ...next, emission: { ...next.emission!, error } };
};

type Followed = { result: Accessor<Emission<unknown> | undefined>; check: Accessor<void> };

export const createFragment: CreateFragmentFn = (<T extends Artifact<'fragment'>>(
  fragment: T,
  fragmentRef: Accessor<FragmentRefs<T['name']> | FragmentRefs<T['name']>[] | null | undefined>,
  options?: Accessor<CreateFragmentOptions>,
) => {
  const client = useClient();
  const id = createUniqueId();

  // Identity, not content: the parent may hand down a new ref object on every change, but only the storage key and the
  // fragment's own arguments select which fragment this is. Refs without a storage key (keyless or non-normalized) have
  // no identity to key by, so their content is the identity.
  //
  // The ref is usually a node of the parent query's store, so what this memo reads is what it depends on: the identity
  // touches only the two ref keys, while the content is read deeply. That is the right grain for a keyless ref, whose
  // only update channel is the parent handing down new content.
  const readKey = (readContent: (ref: object) => unknown) => {
    const ref = fragmentRef();
    return ref == null ? null : computeObserverKey(fragment, readRefIdentity(ref, fragment.name) ?? readContent(ref));
  };
  const currentKey = createMemo(() => readKey((ref) => ref));

  // Not tracked, as `currentKey` tells about every change.
  const readRenderedKey = () => untrack(() => readKey(blankInstances));

  const follow = (key: string | null): Emission<unknown> | AsyncIterable<Emission<unknown>> => {
    // Nothing else that the ref or the options read may run this again, as that would replace a subscription that is
    // still right. The client reads the ref itself, too.
    const execute = (source: Client, next: (operationResult: OperationResult) => void) =>
      untrack(() => {
        const ref = fragmentRef()!;
        return pipe(
          source.executeFragment(fragment, ref, options?.()),
          subscribe({
            next: (value) => {
              // The cache answers `null` for a list if any element is missing.
              next(value.data === null && Array.isArray(ref) ? { ...value, data: undefined } : value);
            },
          }),
        );
      });

    // The cache does not answer at all for a single ref whose data is missing, and waiting for it would never end. The
    // error of this memo reaches every reader, and resetting the error boundary runs it again. A violation of
    // `@required` is an answer, though, which the next one from the cache may repair, so it is passed on.
    const read = (source: Client): Emission<unknown> => {
      if (key === null) return { key: '', data: null, error: undefined, metadata: undefined };

      let state = initObserverState<unknown>();
      execute(source, (operationResult) => {
        state = reduceResult(state, key, operationResult);
      })();
      const { emission } = state;
      if (emission?.data === undefined) throw markSafeError(new Error('Fragment data not found'));
      return emission;
    };

    if (isServer) {
      sendRendered(id, readRenderedKey());
      // Solid serializes what comes from a source, but not a plain value.
      return read(client);
    }

    // Solid does not compare the markup with the data, so only a change after hydration updates it. Thus what the server
    // rendered hydrates with what the server sent, and anything else arrives after that: what the browser holds by
    // now, and all of it if the ref has changed.
    const isSame = matchRendered(id, readRenderedKey);
    const replica = isSame ? getReplica(client) : undefined;
    const first = read(replica ?? client);

    return from<Emission<unknown>>((next) => {
      let state = acceptResult(initObserverState<unknown>(), first);
      let isHeld = isSame === false;
      const pass = () => {
        if (!isHeld) next(state.emission!);
      };

      pass();
      if (isSame !== undefined) {
        isHeld = true;
        queueMicrotask(() => {
          isHeld = false;
          pass();
        });
      }

      if (key === null) return () => {};

      return execute(client, (operationResult) => {
        state = reduceResult(state, key, operationResult);
        pass();
      });
    });
  };

  // Once something that a failed memo depends on has loaded again and turns out the same, Solid drops the error without
  // running the memo again (solidjs/solid#5833). So what can fail is created anew for each key, and depends on nothing
  // that loads.
  //
  // If the page is hydrated while new data is loading, Solid gives `undefined` for a memo that is created then, until that
  // data is there. So `current` can be missing, and its key, too.
  const current: Accessor<Followed | undefined> = createMemo(() => {
    const key = currentKey() as string | null | undefined;
    if (key === undefined) return;

    const result = createMemo(() => follow(key));
    const check = createMemo(() => {
      const emission = result() as Emission<unknown> | undefined;
      if (emission && shouldThrow(emission)) throw emission.error!;
    });
    return { result, check };
  });

  const store = createProjection<{ data: unknown }>(
    () => {
      const emission = current()?.result();
      if (!emission) return new Promise<never>(() => {});

      // `check` alone is not enough. What reads the data depends on the ref, too, through this store, and so loses the
      // error in the same way. If the store has failed as well, it runs again after that, and finds `check`.
      if (shouldThrow(emission)) throw emission.error!;

      const { data } = emission;
      keepScalars(data);
      return { data };
    },
    { data: undefined },
    { key: itemKey },
  );

  // If the store fails while a computation reads it for the first time, Solid does not subscribe that computation to it,
  // and it keeps the error forever, as a condition directly in `<Errored>` would (solidjs/solid#5836). This memo is
  // there before the store fails, so it hears of the recovery, and whatever reads the data depends on it instead.
  const data = createMemo(() => {
    // Before `check`, so that this depends on the store even if `check` throws. Not from the store on the server, as in
    // `createQuery`.
    const value = isServer ? current()!.result()!.data : store.data;
    // The store alone is not enough, as it loses its error (solidjs/solid#5833).
    current()?.check();
    return value;
  });

  return {
    get data() {
      return data();
    },
    get metadata() {
      return current()?.result()?.metadata;
    },
  };
}) as unknown as CreateFragmentFn;
