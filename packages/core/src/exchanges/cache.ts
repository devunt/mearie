import type { Artifact, DataOf, SchemaMeta } from '@mearie/shared';
import type { Exchange, RequestOperation, OperationResult } from '../exchange.ts';
import type { FetchPolicy } from '../client.ts';
import type { CacheNotification, CacheOperations, CacheSnapshot, InvalidateTarget, Patch } from '../cache/types.ts';
import { Cache } from '../cache/cache.ts';
import { applyPatchesImmutable } from '../cache/patch.ts';
import { pipe } from '../stream/pipe.ts';
import { map } from '../stream/operators/map.ts';
import { mergeMap } from '../stream/operators/merge-map.ts';
import { fromValue } from '../stream/sources/from-value.ts';
import { merge } from '../stream/operators/merge.ts';
import { ExchangeError } from '../errors.ts';
import { filter } from '../stream/operators/filter.ts';
import { share } from '../stream/operators/share.ts';
import { tap } from '../stream/operators/tap.ts';
import { takeUntil } from '../stream/operators/take-until.ts';
import { makeSubject } from '../stream/sources/make-subject.ts';
import { empty } from '../stream/sources/empty.ts';
import { isFragmentRef, isFragmentRefArray } from '../cache/utils.ts';
import { copyPlain } from '../utils.ts';

declare module '@mearie/core' {
  interface ExchangeExtensionMap<TMeta extends SchemaMeta> {
    cache: CacheOperations<TMeta>;
  }
  interface OperationMetadataMap<T extends Artifact> {
    cache?: {
      optimisticResponse?: T extends Artifact<'mutation'> ? DataOf<T> : never;
      fetchPolicy?: T extends Artifact<'query'> ? FetchPolicy : never;
    };
  }
  interface OperationResultMetadataMap {
    cache?: {
      stale?: boolean;
      patches?: Patch[];
      /** The cache was cleared. The query has no data until the result of a new request, which is on its way. */
      cleared?: boolean;
    };
  }
}

export type CacheOptions = {
  fetchPolicy?: FetchPolicy;
};

export const cacheExchange = (options: CacheOptions = {}): Exchange<'cache'> => {
  const { fetchPolicy = 'cache-first' } = options;

  return ({ forward, client }) => {
    const cache = new Cache(client.schema);
    // The requests to send once all queries know that the cache is cleared.
    const refetches: (() => void)[] = [];
    let clearCount = 0;

    const getOperationFetchPolicy = (op: RequestOperation): FetchPolicy => {
      if (op.artifact.kind !== 'query') return 'network-only';
      return op.metadata.cache?.fetchPolicy ?? fetchPolicy;
    };

    const shouldRefetchStaleQuery = (op: RequestOperation<'query'>): boolean =>
      getOperationFetchPolicy(op) !== 'cache-only';

    return {
      name: 'cache',
      extension: {
        extract: () => cache.extract(),
        hydrate: (snapshot: CacheSnapshot) => cache.hydrate(snapshot),
        invalidate: (...targets: InvalidateTarget[]) => cache.invalidate(...targets),
        clear: () => {
          clearCount++;
          cache.clear();
          for (const refetch of refetches.splice(0)) refetch();
        },
      },
      io: (ops$) => {
        const subscriptionHasData = new Map<string, boolean>();
        const subscriptionIds = new Map<string, number>();
        const refetch$ = makeSubject<RequestOperation<'query'>>();
        // The queries with a request that has no result yet, and those that show stale data until then because a rollback
        // took data away or because the cache had all of it before their first result.
        const requested = new Set<string>();
        const lost = new Set<string>();

        const fragment$ = pipe(
          ops$,
          filter(
            (op): op is RequestOperation<'fragment'> => op.variant === 'request' && op.artifact.kind === 'fragment',
          ),
          mergeMap((op) => {
            const fragmentRef = op.metadata?.fragment?.ref;

            if (!fragmentRef) {
              return fromValue({
                operation: op,
                errors: [
                  new ExchangeError(
                    'Fragment operation missing fragment.ref in metadata. This usually happens when the wrong fragment reference was passed.',
                    { exchangeName: 'cache' },
                  ),
                ],
              });
            }

            if (isFragmentRefArray(fragmentRef)) {
              const results = makeSubject<OperationResult>();
              const unsubscribes: (() => void)[] = [];
              const subIds: number[] = [];
              const items: unknown[] = [];
              // The items while some of them have no data. The list is `null` until then, which patches cannot change.
              let waiting: unknown[] | undefined;

              for (const [index, ref] of fragmentRef.entries()) {
                const listener = (notification: CacheNotification) => {
                  if (waiting && notification.type === 'patch') {
                    waiting[index] = applyPatchesImmutable(waiting[index], notification.patches);
                    if (waiting.includes(null)) return;
                    const data = waiting;
                    const { stale } = cache.readFragments(op.artifact, fragmentRef);
                    waiting = undefined;
                    results.next({
                      operation: op,
                      data,
                      ...(stale && { metadata: { cache: { stale: true } } }),
                      errors: [],
                    });
                  } else if (notification.type === 'patch') {
                    const indexedPatches: Patch[] = notification.patches.map(
                      (patch) => ({ ...patch, path: [index, ...patch.path] }) as Patch,
                    );
                    results.next({ operation: op, metadata: { cache: { patches: indexedPatches } }, errors: [] });
                  } else {
                    const { data, stale } = cache.readFragments(op.artifact, fragmentRef);
                    if (data !== null && stale) {
                      // Other items can still have patches, which would be applied to data that has the changes.
                      for (const subId of subIds) {
                        cache.dropPending(subId);
                      }
                      waiting = undefined;
                      results.next({
                        operation: op,
                        data,
                        metadata: { cache: { stale: true } },
                        errors: [],
                      });
                    }
                  }
                };

                const { data, subId, unsubscribe } = cache.subscribeFragment(op.artifact, ref, listener);
                subIds.push(subId);
                items.push(data);
                unsubscribes.push(unsubscribe);
              }
              if (items.includes(null)) waiting = items;

              const { data: initialData, stale: initialStale } = cache.readFragments(op.artifact, fragmentRef);

              const teardown$ = pipe(
                ops$,
                filter((operation) => operation.variant === 'teardown' && operation.key === op.key),
                tap(() => {
                  for (const unsub of unsubscribes) unsub();
                  results.complete();
                }),
              );

              const initial = fromValue({
                operation: op,
                data: initialData,
                ...(initialStale && { metadata: { cache: { stale: true } } }),
                errors: [],
              });

              return pipe(merge(initial, results.source), takeUntil(teardown$));
            }

            if (!isFragmentRef(fragmentRef)) {
              return fromValue({
                operation: op,
                data: fragmentRef,
                errors: [],
              });
            }

            const results = makeSubject<OperationResult>();

            const listener = (notification: CacheNotification) => {
              // A fragment that starts without data has sent no result that patches could change.
              if (data === null) return;

              if (notification.type === 'patch') {
                results.next({ operation: op, metadata: { cache: { patches: notification.patches } }, errors: [] });
              } else {
                const { data: staleData, stale: isStale } = cache.readFragment(op.artifact, fragmentRef);
                if (staleData !== null && isStale) {
                  results.next({
                    operation: op,
                    data: staleData,
                    metadata: { cache: { stale: true } },
                    errors: [],
                  });
                }
              }
            };

            const { data, stale, unsubscribe } = cache.subscribeFragment(op.artifact, fragmentRef, listener);

            const teardown$ = pipe(
              ops$,
              filter((operation) => operation.variant === 'teardown' && operation.key === op.key),
              tap(() => {
                unsubscribe();
                results.complete();
              }),
            );

            const initial =
              data === null
                ? empty()
                : fromValue({
                    operation: op,
                    data,
                    ...(stale && { metadata: { cache: { stale: true } } }),
                    errors: [],
                  });

            return pipe(merge(initial, results.source), takeUntil(teardown$));
          }),
        );

        const nonCache$ = pipe(
          ops$,
          filter(
            (op): op is RequestOperation =>
              op.variant === 'request' &&
              (op.artifact.kind === 'mutation' ||
                op.artifact.kind === 'subscription' ||
                (op.artifact.kind === 'query' && getOperationFetchPolicy(op) === 'network-only')),
          ),
          tap((op) => {
            if (op.artifact.kind === 'mutation' && op.metadata?.cache?.optimisticResponse) {
              cache.writeOptimistic(op.key, op.artifact, op.variables, op.metadata.cache.optimisticResponse);
            }
          }),
        );

        const query$ = pipe(
          ops$,
          filter(
            (op): op is RequestOperation<'query'> =>
              op.variant === 'request' &&
              op.artifact.kind === 'query' &&
              getOperationFetchPolicy(op) !== 'network-only',
          ),
          map((op) => ({ ...op, variables: copyPlain(op.variables) })),
          share(),
        );

        const cache$ = pipe(
          query$,
          mergeMap((op) => {
            const operationFetchPolicy = getOperationFetchPolicy(op);
            const results = makeSubject<OperationResult>();
            let subId = -1;

            const listener = (notification: CacheNotification) => {
              if (notification.type === 'patch') {
                // A cache-only query has no request that brings its first data. Once all of it is cached, a patch replaces
                // the whole data.
                if (
                  operationFetchPolicy === 'cache-only' &&
                  notification.patches.some(({ path }) => path.length === 0)
                ) {
                  const { stale } = cache.readQuery(op.artifact, op.variables);
                  subscriptionHasData.set(op.key, true);
                  results.next({
                    operation: op,
                    data: applyPatchesImmutable<unknown>(null, notification.patches),
                    ...(stale && { metadata: { cache: { stale: true } } }),
                    errors: [],
                  });
                  return;
                }

                if (!subscriptionHasData.get(op.key)) return;
                results.next({
                  operation: op,
                  metadata: { cache: { patches: notification.patches } },
                  errors: [],
                });
              } else if (notification.type === 'lost') {
                const hadData = subscriptionHasData.get(op.key);

                if (operationFetchPolicy === 'cache-only') {
                  cache.resetData(subId);
                  if (hadData) results.next({ operation: op, data: null, errors: [] });
                  return;
                }

                if (!hadData) return;
                lost.add(op.key);
                results.next({ operation: op, metadata: { cache: { patches: [], stale: true } }, errors: [] });
                // The query can have stopped in its callback.
                if (subscriptionHasData.has(op.key) && !requested.has(op.key)) refetch$.next(op);
              } else if (notification.type === 'cleared') {
                subscriptionHasData.set(op.key, false);
                lost.delete(op.key);

                // A request that is under way is sent again, too, as its answer can be from before the clear.
                if (operationFetchPolicy !== 'cache-only') {
                  refetches.push(() => {
                    if (subscriptionHasData.has(op.key)) {
                      refetch$.next({ ...op, metadata: { ...op.metadata, retry: undefined } });
                    }
                  });
                }

                // Also without data, as the receiver can still show an error, or the data of its previous variables.
                results.next({ operation: op, metadata: { cache: { cleared: true } }, errors: [] });

                if (operationFetchPolicy === 'cache-only' && subscriptionHasData.has(op.key)) {
                  // A callback can have written to the cache already.
                  const { data } = cache.readQuery(op.artifact, op.variables);
                  subscriptionHasData.set(op.key, data !== null);
                  results.next({ operation: op, data, errors: [] });
                }
              } else {
                if (!cache.isStale(subId)) return;
                const { data: staleData } = cache.readQuery(op.artifact, op.variables);
                if (staleData !== null) {
                  if (!subscriptionHasData.get(op.key)) {
                    subscriptionHasData.set(op.key, true);
                    lost.add(op.key);
                  }
                  results.next({
                    operation: op,
                    data: staleData,
                    metadata: { cache: { stale: true } },
                    errors: [],
                  });
                }
                if (shouldRefetchStaleQuery(op)) {
                  // The operation may be a retry of an earlier request. This request is a new one, with all its attempts.
                  refetch$.next({ ...op, metadata: { ...op.metadata, retry: undefined } });
                }
              }
            };

            const { data, stale, subId: id, unsubscribe } = cache.subscribeQuery(op.artifact, op.variables, listener);
            subId = id;
            subscriptionIds.set(op.key, id);

            subscriptionHasData.set(op.key, data !== null);

            const teardown$ = pipe(
              ops$,
              filter((o) => o.variant === 'teardown' && o.key === op.key),
              tap(() => {
                unsubscribe();
                subscriptionHasData.delete(op.key);
                subscriptionIds.delete(op.key);
                requested.delete(op.key);
                lost.delete(op.key);
                results.complete();
              }),
            );

            const initial =
              data === null
                ? operationFetchPolicy === 'cache-only'
                  ? fromValue({ operation: op, data: null, errors: [] as never })
                  : empty()
                : fromValue({
                    operation: op,
                    data,
                    ...(stale && { metadata: { cache: { stale: true } } }),
                    errors: [],
                  });

            const stream$ = pipe(merge(initial, results.source), takeUntil(teardown$));

            if (stale && shouldRefetchStaleQuery(op)) {
              refetch$.next(op);
            }

            return stream$;
          }),
        );

        const network$ = pipe(
          query$,
          filter((op) => {
            const operationFetchPolicy = getOperationFetchPolicy(op);
            const { data } = cache.readQuery(op.artifact, op.variables);
            return (
              operationFetchPolicy === 'cache-and-network' || (operationFetchPolicy === 'cache-first' && data === null)
            );
          }),
        );

        const teardown$ = pipe(
          ops$,
          filter((op) => op.variant === 'teardown'),
          // A mutation that is torn down before its result gets none, so its optimistic response is removed here.
          tap((op) => cache.removeOptimistic(op.key)),
        );

        const forward$ = pipe(
          merge(
            nonCache$,
            pipe(
              merge(network$, refetch$.source),
              tap((op) => requested.add(op.key)),
            ),
            teardown$,
          ),
          forward,
          mergeMap((result) => {
            requested.delete(result.operation.key);
            const wasLost = lost.delete(result.operation.key);

            const layer =
              result.operation.variant === 'request' &&
              result.operation.artifact.kind === 'mutation' &&
              result.operation.metadata?.cache?.optimisticResponse
                ? result.operation.key
                : undefined;

            const hasErrors = !!result.errors && result.errors.length > 0;
            const clearCountBefore = clearCount;

            // A field that failed is null in the data, which the cache could not tell from a field that is null.
            if (result.operation.variant === 'request' && result.data && !hasErrors) {
              cache.writeQuery(result.operation.artifact, result.operation.variables, result.data, layer);
            } else if (layer !== undefined) {
              cache.removeOptimistic(layer);
            }

            if (
              result.operation.variant !== 'request' ||
              result.operation.artifact.kind !== 'query' ||
              getOperationFetchPolicy(result.operation) === 'network-only' ||
              hasErrors
            ) {
              return fromValue(result);
            }

            // A callback cleared the cache during the write, which has sent a new request for this query.
            if (clearCount !== clearCountBefore) return empty();

            const hadData = subscriptionHasData.get(result.operation.key);
            if (hadData) {
              const { data } = cache.readQuery(
                result.operation.artifact as Artifact<'query'>,
                result.operation.variables,
              );
              if (data !== null) {
                // The patches have brought the data. If it is the same as before, there were none to end `stale`.
                return wasLost
                  ? fromValue({ operation: result.operation, metadata: { cache: { patches: [] } }, errors: [] })
                  : empty();
              }

              return fromValue({
                operation: result.operation,
                data: undefined,
                errors: [
                  new ExchangeError(
                    'Cache failed to denormalize the network response. This is likely a bug in the cache normalizer.',
                    { exchangeName: 'cache' },
                  ),
                ],
              });
            }

            // The listener ignored patches until now, and the full read below has the changes of those that still wait.
            const subId = subscriptionIds.get(result.operation.key);
            if (subId !== undefined) {
              cache.dropPending(subId);
            }
            subscriptionHasData.set(result.operation.key, true);

            const { data } = cache.readQuery(
              result.operation.artifact as Artifact<'query'>,
              result.operation.variables,
            );
            if (data !== null) {
              return fromValue({ ...result, data });
            }

            return fromValue({
              operation: result.operation,
              data: undefined,
              errors: [
                new ExchangeError(
                  'Cache failed to denormalize the network response. This is likely a bug in the cache normalizer.',
                  { exchangeName: 'cache' },
                ),
              ],
            });
          }),
        );

        return merge(fragment$, cache$, forward$);
      },
    };
  };
};
