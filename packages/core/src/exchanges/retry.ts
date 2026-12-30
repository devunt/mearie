import type { Exchange, Operation } from '../exchange.ts';
import { type OperationError, isExchangeError } from '../errors.ts';
import { pipe } from '../stream/pipe.ts';
import { mergeMap } from '../stream/operators/merge-map.ts';
import { filter } from '../stream/operators/filter.ts';
import { takeUntil } from '../stream/operators/take-until.ts';
import { delay } from '../stream/operators/delay.ts';
import { fromArray } from '../stream/sources/from-array.ts';
import { fromValue } from '../stream/sources/from-value.ts';
import { merge } from '../stream/operators/merge.ts';
import { makeSubject } from '../stream/sources/make-subject.ts';
import { tap } from '../stream/operators/tap.ts';

declare module '@mearie/core' {
  interface OperationMetadataMap {
    retry?: {
      attempt: number;
      delay: number;
    };
  }
}

const defaultShouldRetry = (error: OperationError): boolean =>
  isExchangeError(error, 'http') && error.extensions?.statusCode !== undefined && error.extensions.statusCode >= 500;

export type RetryOptions = {
  maxAttempts?: number;
  backoff?: (attempt: number) => number;
  shouldRetry?: (error: OperationError) => boolean;
};

export const retryExchange = (options: RetryOptions = {}): Exchange => {
  const {
    maxAttempts = 3,
    backoff = (attempt) => Math.min(1000 * 2 ** attempt, 30_000),
    shouldRetry = defaultShouldRetry,
  } = options;

  return ({ forward }) => ({
    name: 'retry',
    io: (ops$) => {
      const { source: retries$, next } = makeSubject<Operation>();
      const active = new Set<string>();

      const teardown$ = pipe(
        ops$,
        filter((op) => op.variant === 'teardown'),
        tap((op) => {
          active.delete(op.key);
        }),
      );

      const requests$ = pipe(
        ops$,
        filter((op) => op.variant === 'request'),
        tap((op) => {
          active.add(op.key);
        }),
      );

      const retriesDelayed$ = pipe(
        retries$,
        filter((op) => active.has(op.key)),
        mergeMap((op) => {
          const teardown$ = pipe(
            ops$,
            filter((operation) => operation.variant === 'teardown' && operation.key === op.key),
          );

          return pipe(
            fromValue(op),
            delay(op.metadata.retry!.delay),
            takeUntil(teardown$),
            // Ends the failed attempt, as the exchanges below may still hold a subscription for it.
            mergeMap((op) => fromArray<Operation>([{ variant: 'teardown', key: op.key, metadata: {} }, op])),
          );
        }),
      );

      return pipe(
        merge(requests$, retriesDelayed$, teardown$),
        forward,
        filter((result) => {
          if (!result.errors || result.errors.length === 0) {
            return true;
          }

          if (result.operation.variant === 'request' && result.operation.artifact.kind === 'mutation') {
            return true;
          }

          const attempt = result.operation.metadata.retry?.attempt ?? 0;

          if (attempt >= maxAttempts - 1) {
            return true;
          }

          if (!result.errors.some((error) => shouldRetry(error))) {
            return true;
          }

          next({
            ...result.operation,
            metadata: {
              ...result.operation.metadata,
              dedup: {
                skip: true,
              },
              retry: {
                attempt: attempt + 1,
                delay: backoff(attempt),
              },
            },
          });

          return false;
        }),
      );
    },
  });
};
