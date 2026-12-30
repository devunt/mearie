import type { Exchange, Operation, RequestOperation } from '../exchange.ts';
import { pipe } from '../stream/pipe.ts';
import { filter } from '../stream/operators/filter.ts';
import { merge } from '../stream/operators/merge.ts';
import { mergeMap } from '../stream/operators/merge-map.ts';
import { delay } from '../stream/operators/delay.ts';
import { empty } from '../stream/sources/empty.ts';
import { fromArray } from '../stream/sources/from-array.ts';
import { stringify } from '../utils.ts';
import { fromValue } from '../stream/index.ts';

const makeDedupKey = (op: RequestOperation): string => {
  // The cache decides by the policy where the results of a query come from, and whether it gets later updates.
  const fetchPolicy = op.artifact.kind === 'query' ? op.metadata.cache?.fetchPolicy : undefined;

  return `${op.artifact.name}:${fetchPolicy ?? ''}:${stringify(op.variables)}`;
};

declare module '@mearie/core' {
  interface OperationMetadataMap {
    dedup?: {
      skip?: boolean;
    };
  }
}

/** A request that was forwarded once, for every operation that joined it. */
type SharedRequest = {
  key: string;
  dedupKey: string;
  subscribers: Set<string>;
};

/**
 * Prevents duplicate in-flight operations by deduplicating requests with identical artifact names and variables.
 *
 * Operations are considered identical if they have the same artifact name and serialized variables, and queries also
 * need the same fetch policy. A query without one differs from a query that sets the default of the cache, which is not
 * known here.
 * Mutations are never deduplicated. An operation is "in-flight" from when it's first seen until its first result.
 * An identical operation that arrives in that time joins it, and gets all of its results until it is torn down.
 * One that arrives later is forwarded on its own. An operation with `dedup.skip` never joins another one, and is not
 * joined either.
 *
 * Each forwarded operation has a key of its own, as it can outlive the operation it was first forwarded for.
 *
 * Caveats:
 *
 * 1. Upstream metadata is lost when operations are deduplicated. The result will contain the metadata
 * from the operation that actually went through the pipeline, not from deduplicated operations.
 * This preserves downstream metadata (retry attempts, cache status) but means custom upstream metadata
 * from deduplicated operations will not appear in results.
 * @internal
 * @returns An exchange that deduplicates in-flight operations.
 */
export const dedupExchange = (): Exchange => {
  return ({ forward }) => ({
    name: 'dedup',
    io: (ops$) => {
      // By the key they were forwarded with.
      const requests = new Map<string, SharedRequest>();
      // By the key of each operation that joined.
      const joined = new Map<string, SharedRequest>();
      // By dedup key. Only requests that can still be joined.
      const inflight = new Map<string, SharedRequest>();
      let count = 0;

      // Takes an operation out of its request. Returns the teardown of the request if nobody else waits for it.
      const leave = (key: string): Operation[] => {
        const request = joined.get(key);
        if (!request) return [];

        joined.delete(key);
        request.subscribers.delete(key);
        if (request.subscribers.size > 0) return [];

        requests.delete(request.key);
        if (inflight.get(request.dedupKey) === request) inflight.delete(request.dedupKey);

        return [{ variant: 'teardown', key: request.key, metadata: {} }];
      };

      const skip$ = pipe(
        ops$,
        filter(
          (op) => op.variant === 'request' && (op.artifact.kind === 'mutation' || op.artifact.kind === 'fragment'),
        ),
      );

      // An operation that is sent again, like a retry, leaves its old request first. This has to happen before it joins
      // a new one, so this stream is merged before `deduplicate$`.
      const teardown$ = pipe(
        ops$,
        filter((op) => op.variant === 'teardown' || joined.has(op.key)),
        mergeMap((op) => fromArray<Operation>(joined.has(op.key) ? leave(op.key) : [op])),
      );

      const deduplicate$ = pipe(
        ops$,
        filter(
          (op): op is RequestOperation =>
            op.variant === 'request' && op.artifact.kind !== 'mutation' && op.artifact.kind !== 'fragment',
        ),
        mergeMap((op) => {
          const dedupKey = makeDedupKey(op);
          const skip = op.metadata.dedup?.skip ?? false;

          const shared = skip ? undefined : inflight.get(dedupKey);
          const request = shared ?? { key: `${op.key}:${++count}`, dedupKey, subscribers: new Set() };

          request.subscribers.add(op.key);
          joined.set(op.key, request);

          if (shared) {
            return empty();
          }

          requests.set(request.key, request);
          if (!skip) inflight.set(dedupKey, request);

          return fromValue<Operation>({ ...op, key: request.key });
        }),
        delay(0),
        filter((op) => requests.has(op.key)),
      );

      return pipe(
        merge(skip$, teardown$, deduplicate$),
        forward,
        mergeMap((result) => {
          if (
            result.operation.variant !== 'request' ||
            result.operation.artifact.kind === 'mutation' ||
            result.operation.artifact.kind === 'fragment'
          ) {
            return fromValue(result);
          }

          const request = requests.get(result.operation.key);

          if (!request) {
            return empty();
          }

          if (inflight.get(request.dedupKey) === request) {
            inflight.delete(request.dedupKey);
          }

          return fromArray(
            [...request.subscribers].map((key) => ({ ...result, operation: { ...result.operation, key } })),
          );
        }),
      );
    },
  });
};
