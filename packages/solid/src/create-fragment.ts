import { createMemo, createProjection, createUniqueId, from, untrack, type Accessor } from 'solid-js';
import { isServer, markSafeError } from '@solidjs/web';
import type { Artifact, Client, DataOf, FragmentOptions, FragmentRefs, OperationResult } from '@mearie/core';
import {
  acceptResult,
  applyPatchesImmutable,
  computeObserverKey,
  initObserverState,
  readRefIdentity,
  reduceFragmentResult,
} from '@mearie/core';
import { pipe, subscribe } from '@mearie/core/stream';
import { getReplica, matchRendered, sendRendered } from './cache-transfer.ts';
import { useClient } from './client-provider.ts';
import { itemKey, keepScalars, type Emission } from './emission.ts';

export type CreateFragmentOptions = FragmentOptions;

export type Fragment<T extends Artifact<'fragment'>> = {
  data: DataOf<T>;
  metadata: OperationResult['metadata'];
};

export type FragmentList<T extends Artifact<'fragment'>> = {
  data: DataOf<T>[];
  metadata: OperationResult['metadata'];
};

export type OptionalFragment<T extends Artifact<'fragment'>> = {
  data: DataOf<T> | null;
  metadata: OperationResult['metadata'];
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
  const currentKey = createMemo(() => {
    const ref = fragmentRef();
    return ref == null ? null : computeObserverKey(fragment, readRefIdentity(ref, fragment.name) ?? ref);
  });

  const result = createMemo<Emission<unknown>>(() => {
    const key = currentKey();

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
    // error of this memo reaches every reader, and resetting the error boundary runs it again. Solid would replace the
    // message in production.
    const read = (source: Client): Emission<unknown> => {
      if (key === null) return { key: '', data: null, error: undefined, metadata: undefined };

      let answer: Partial<OperationResult> = {};
      execute(source, (value) => {
        answer = value;
      })();
      if (answer.data === undefined) throw markSafeError(new Error('Fragment data not found'));
      return { key, data: answer.data, error: undefined, metadata: answer.metadata };
    };

    if (isServer) {
      sendRendered(id, key);
      // Solid serializes what comes from a source, but not a plain value.
      return read(client);
    }

    // Solid does not compare the markup with the data, so only a change after hydration updates it. Thus what the server
    // rendered hydrates with what the server sent, and anything else arrives after that: what the browser holds by
    // now, and all of it if the ref has changed.
    const isSame = matchRendered(id, key);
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
        state = reduceFragmentResult(state, key, operationResult, { applyPatches: applyPatchesImmutable });
        pass();
      });
    });
  });

  const store = createProjection<{ data: unknown }>(
    () => {
      const { data } = result();
      keepScalars(data);
      return { data };
    },
    { data: undefined },
    { key: itemKey },
  );

  return {
    get data() {
      return store.data;
    },
    get metadata() {
      return result().metadata;
    },
  };
}) as unknown as CreateFragmentFn;
