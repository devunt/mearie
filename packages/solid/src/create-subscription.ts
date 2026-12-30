import { createMemo, from, untrack, type Accessor } from 'solid-js';
import { isServer } from '@solidjs/web';
import type {
  VariablesOf,
  DataOf,
  Artifact,
  SubscriptionOptions,
  OperationResult,
  AggregatedError,
} from '@mearie/core';
import { computeObserverKey, initObserverState, reduceObserverResult } from '@mearie/core';
import { pipe, subscribe } from '@mearie/core/stream';
import { useClient } from './client-provider.ts';
import { shouldThrow, type Emission } from './emission.ts';

export type Subscription<T extends Artifact<'subscription'>> = {
  readonly data: DataOf<T> | undefined;
  readonly metadata: OperationResult['metadata'];
};

export type CreateSubscriptionOptions<T extends Artifact<'subscription'>> = SubscriptionOptions & {
  skip?: boolean;
  onData?: (data: DataOf<T>) => void;
  onError?: (error: AggregatedError) => void;
};

export const createSubscription = <T extends Artifact<'subscription'>>(
  subscription: T,
  ...[variables, options]: VariablesOf<T> extends Record<string, never>
    ? [undefined?, Accessor<CreateSubscriptionOptions<T>>?]
    : [Accessor<VariablesOf<T>>, Accessor<CreateSubscriptionOptions<T>>?]
): Subscription<T> => {
  type Data = DataOf<T>;

  const client = useClient();

  // These are gated by equality, so that neither a new object with the same variables nor anything else the options
  // read replaces a live subscription.
  const request = createMemo(
    () => {
      const current = typeof variables === 'function' ? variables() : undefined;
      return { key: computeObserverKey(subscription, current), variables: current };
    },
    { equals: (a, b) => a.key === b.key },
  );
  const skip = createMemo(() => options?.()?.skip ?? false);

  const readOptions = () => untrack(() => options?.());

  // Ahead of `result`, which gets an event only after the callbacks, and not at all if one of them ends the
  // subscription.
  let state = initObserverState<Data>();

  const result = createMemo<Emission<Data>>(() => {
    const { key, variables: current } = request();
    const isSkipped = skip();
    const currentOptions = readOptions();

    // An error without data is not kept, as it would bring back the error boundary that this change has just closed.
    const last = state.emission;
    const shown: Emission<Data> =
      last?.key === key && last.data !== undefined
        ? last
        : { key, data: undefined, error: undefined, metadata: undefined };

    // Solid serializes what comes from a source into the page, but not a plain value.
    if (isServer || isSkipped) return shown;

    return from<Emission<Data>>((next, fail) => {
      let isClosed = false;
      let unsubscribe: (() => void) | undefined;

      // The next event may never come, so nothing may wait for it.
      next(shown);

      const start = (): void => {
        if (isClosed) return;

        unsubscribe = pipe(
          // @ts-expect-error - conditional signature makes this hard to type correctly
          client.executeSubscription(subscription, current, currentOptions),
          subscribe({
            next: (operationResult) => {
              state = reduceObserverResult(state, key, operationResult);
              const emission = state.emission!;
              next(emission);

              const callbacks = readOptions();
              if (emission.error) callbacks?.onError?.(emission.error);
              else callbacks?.onData?.(emission.data!);
            },
          }),
        );
      };

      // Not earlier, for two reasons. While this memo runs, Solid forbids the callbacks to write to signals, and events
      // may arrive at once. And while the page is hydrated, the data has to be what the server rendered.
      void Promise.resolve().then(start).catch(fail);

      return () => {
        isClosed = true;
        unsubscribe?.();
      };
    });
  });

  // An event replaces the data as a whole, so there is no store, which would rewrite events that the app has kept.
  const data = createMemo(() => {
    const emission = result();
    if (shouldThrow(emission)) throw emission.error!;
    return emission.data;
  });
  const metadata = createMemo(() => result().metadata);

  return {
    get data() {
      return data();
    },
    get metadata() {
      return metadata();
    },
  };
};
