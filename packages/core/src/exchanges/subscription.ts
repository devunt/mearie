import type { Exchange, Operation, OperationResult, RequestOperation } from '../exchange.ts';
import { ExchangeError, GraphQLError } from '../errors.ts';
import { pipe } from '../stream/pipe.ts';
import { filter } from '../stream/operators/filter.ts';
import { mergeMap } from '../stream/operators/merge-map.ts';
import { merge } from '../stream/operators/merge.ts';
import { takeUntil } from '../stream/operators/take-until.ts';
import { make } from '../stream/sources/make.ts';

type GraphQLResponse = {
  data?: unknown;
  errors?: readonly {
    message: string;
    path?: readonly (string | number)[];
    locations?: readonly { line: number; column: number }[];
    extensions?: Record<string, unknown>;
  }[];
  extensions?: Record<string, unknown>;
};

export interface SubscriptionClient {
  subscribe(
    payload: { operationName?: string; query: string; variables?: Record<string, unknown> },
    sink: {
      next: (result: unknown) => void;
      error: (error: unknown) => void;
      complete: () => void;
    },
  ): () => void;
}

export type SubscriptionExchangeOptions = {
  client: SubscriptionClient;
};

declare module '@mearie/core' {
  interface OperationMetadataMap {
    subscription?: {
      transport?: boolean;
    };
  }
}

const shouldHandle = (op: Operation): op is RequestOperation =>
  op.variant === 'request' && (op.artifact.kind === 'subscription' || op.metadata.subscription?.transport === true);

/**
 * Creates an exchange for handling GraphQL subscriptions using a subscription client.
 *
 * This exchange accepts subscription clients from graphql-ws, graphql-sse, or any client
 * implementing the Observer pattern.
 * @internal
 * @param options - Configuration options for the subscription exchange.
 * @returns An exchange that handles subscription operations.
 * @example
 * // With graphql-ws
 * import { createClient } from 'graphql-ws';
 *
 * const wsClient = createClient({
 *   url: 'ws://localhost:4000/graphql',
 * });
 *
 * subscriptionExchange({ client: wsClient })
 * @example
 * // With graphql-sse
 * import { createClient } from 'graphql-sse';
 *
 * const sseClient = createClient({
 *   url: 'http://localhost:4000/graphql/stream',
 * });
 *
 * subscriptionExchange({ client: sseClient })
 */
export const subscriptionExchange = (options: SubscriptionExchangeOptions): Exchange => {
  const { client } = options;

  return ({ forward }) => ({
    name: 'subscription',
    io: (ops$) => {
      const subscription$ = pipe(
        ops$,
        filter(shouldHandle),
        mergeMap((op) => {
          const teardown$ = pipe(
            ops$,
            filter((operation) => operation.variant === 'teardown' && operation.key === op.key),
          );

          const source$ = make<OperationResult>((observer) => {
            let unsubscribe: (() => void) | undefined;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let failures = 0;
            let completed = false;

            const doSubscribe = () => {
              if (completed) return;

              let failed = false;

              const stop = client.subscribe(
                {
                  operationName: op.artifact.name,
                  query: op.artifact.body,
                  variables: op.variables as Record<string, unknown>,
                },
                {
                  next: (result) => {
                    // Whatever it contains, an event shows that the subscription works.
                    failures = 0;

                    const response = result as GraphQLResponse;

                    try {
                      observer.next({
                        operation: op,
                        data: response.data,
                        errors: response.errors?.map(
                          (err) =>
                            new GraphQLError(err.message, {
                              path: err.path,
                              locations: err.locations,
                              extensions: err.extensions,
                            }),
                        ),
                        extensions: response.extensions,
                      });
                    } catch (error) {
                      // Prevent downstream exceptions from propagating back
                      // into the transport client, which would kill the connection.
                      // Re-emit as an error result so onError callbacks are called.
                      try {
                        observer.next({
                          operation: op,
                          errors: [
                            new ExchangeError(error instanceof Error ? error.message : String(error), {
                              exchangeName: 'subscription',
                              cause: error,
                            }),
                          ],
                        });
                      } catch {
                        // noop
                      }
                    }
                  },
                  error: (error) => {
                    observer.next({
                      operation: op,
                      errors: [
                        new ExchangeError(error instanceof Error ? error.message : String(error), {
                          exchangeName: 'subscription',
                          cause: error,
                        }),
                      ],
                    });

                    failed = true;
                    unsubscribe = undefined;

                    // The error may have made the app close the subscription.
                    if (completed) return;

                    // The same delays as the default of `retryExchange`.
                    timer = setTimeout(doSubscribe, Math.min(1000 * 2 ** failures++, 30_000));
                  },
                  complete: observer.complete,
                },
              );

              // The client can report an error before it returns.
              if (!failed) unsubscribe = stop;
            };

            void Promise.resolve().then(doSubscribe);

            return () => {
              completed = true;
              clearTimeout(timer);
              unsubscribe?.();
            };
          });

          return pipe(source$, takeUntil(teardown$));
        }),
      );

      const forward$ = pipe(
        ops$,
        filter((op) => !shouldHandle(op)),
        forward,
      );

      return merge(subscription$, forward$);
    },
  });
};
