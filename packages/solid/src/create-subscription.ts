import { createMemo, from, untrack, type Accessor } from 'solid-js';
import { isServer } from '@solidjs/web';
import type { VariablesOf, DataOf, Artifact, SubscriptionOptions, OperationResult } from '@mearie/core';
import {
  AggregatedError,
  ExchangeError,
  acceptResult,
  computeObserverKey,
  initObserverState,
  reduceObserverResult,
} from '@mearie/core';
import { pipe, subscribe } from '@mearie/core/stream';
import { useClient } from './client-provider.ts';
import { copyPlain, shouldThrow, type Emission } from './emission.ts';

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
      const current = copyPlain(typeof variables === 'function' ? variables() : undefined);
      return { key: computeObserverKey(subscription, current), variables: current };
    },
    { equals: (a, b) => a.key === b.key },
  );
  const skip = createMemo(() => options?.()?.skip ?? false);

  const readOptions = () => untrack(() => options?.());

  // Ahead of `result`, which gets an event only after the callbacks, and not at all if one of them ends the
  // subscription.
  let last: Emission<Data> | undefined;

  const result = createMemo<Emission<Data>>(() => {
    const { key, variables: current } = request();
    const isSkipped = skip();
    const given = readOptions();
    // Copied, as this run is the only one that sees the metadata for these variables while something else loads.
    const currentOptions = given && { ...given, metadata: copyPlain(untrack(() => given.metadata)) };

    // An emission that throws is not kept, as it would bring back the error boundary that this change has just closed.
    const shown: Emission<Data> =
      last?.key === key && !shouldThrow(last) ? last : { key, data: undefined, error: undefined, metadata: undefined };

    // Solid serializes what comes from a source into the page, but not a plain value.
    if (isServer || isSkipped) return shown;

    return from<Emission<Data>>((next, fail) => {
      let state = acceptResult(initObserverState<Data>(), shown);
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
              if (shouldThrow(state.emission!)) {
                // The event before a violation of `@required` is out of date.
                state = acceptResult(state, { ...state.emission!, data: undefined });
              }

              const emission = state.emission!;
              last = emission;
              next(emission);

              const callbacks = readOptions();
              if (emission.error) callbacks?.onError?.(emission.error);
              else callbacks?.onData?.(emission.data!);
            },
          }),
        );
      };

      const report = (error: unknown): void => {
        fail(error);

        // The error boundary gets the error only if something reads the data.
        const callbacks = readOptions();
        if (!callbacks?.onError) {
          console.error(error);
          return;
        }

        const message = error instanceof Error ? error.message : String(error);
        callbacks.onError(
          new AggregatedError([new ExchangeError(message, { exchangeName: 'subscription', cause: error })]),
        );
      };

      // Not earlier, for two reasons. While this memo runs, Solid forbids the callbacks to write to signals, and events
      // may arrive at once. And while the page is hydrated, the data has to be what the server rendered.
      void Promise.resolve().then(start).catch(report);

      return () => {
        isClosed = true;
        unsubscribe?.();
      };
    });
  });

  // An event replaces the data as a whole, so there is no store, which would rewrite events that the app has kept.
  const view = createMemo<Accessor<Data | undefined>>(() => {
    const emission = result();
    if (!shouldThrow(emission)) return () => emission.data;

    // This memo depends on nothing, so only `reset` of `<Errored>` runs it again. Thrown by a memo with dependencies,
    // the error would also be gone once variables that were loading turn out the same (solidjs/solid#5833).
    let isThrown = false;
    return createMemo((): undefined => {
      if (isThrown) return;

      isThrown = true;
      throw emission.error!;
    });
  });
  // Not in one memo with the above, which `reset` would run again, too, so that the error would be thrown again.
  const data = createMemo(() => view()());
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
