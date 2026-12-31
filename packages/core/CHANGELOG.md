# @mearie/core

## 0.10.0

### Minor Changes

- 817d381: Request active queries again after `client.extension('cache').clear()`. The method dropped the queries together with the data, so a component that stayed on screen kept the old data, for example that of the previous user after a logout, and got no update from the cache any more. Active queries now go back to loading without data, or to their `initialData`, and get their data from a new request. A `cache-only` query sends no request and its data becomes `null`. `network-only` queries and those with `skip` don't follow the cache and keep their data.
- 2cf57e2: Tell apart variables and field arguments that differ only in a date. The keys of queries, requests and cached fields were built from the own properties of a value, and a `Date` has none, so all dates gave the same key. A query did not run again when only a date changed. Without a transformer for the scalar, it could also get the cached data or the response of a query for another date. A value with a `toJSON` method, such as a `Date` or a `Temporal` object, is now represented in the key by what that method returns, which is also what `JSON.stringify` sends to the server.

  **React: check for dates that are created while rendering.** With `{ now: new Date() }` as the variables, every render now has new variables, as it already did with `new Date().toISOString()`. `useQuery` and `useSubscription` then start again after every render: the data never arrives, requests go out without end, or React stops with "Maximum update depth exceeded". This also applies if the transformer of the scalar only sends the day, because the key is made from the date itself. Keep such a date in a state or a memo, for example `useMemo(() => new Date(), [])`.

### Patch Changes

- a69eb37: Do not send a query or mutation whose `signal` is already aborted when it starts. This affected operations that start through a hook or `executeQuery` and `executeMutation`: the operation completed at once without a result, but its request was still sent, so an aborted mutation changed data on the server. Nothing could cancel the request afterwards, and an aborted query kept its subscription to the cache.
- 124695c: Accept a `bigint` in variables and field arguments. The keys of queries, requests and cached fields were built with `JSON.stringify`, which throws for a `bigint`. In the framework packages, a query with such a variable failed with `Do not know how to serialize a BigInt` even with a transformer for the scalar, because its key is built from the value that the app passes. Without a transformer, `dedupExchange` and `cacheExchange` failed too. The keys now contain the `bigint`, and tell `1n` apart from `1` and `"1"`.

  To send a `bigint` to the server, the scalar still needs a transformer that turns it into a string or a number, as JSON has no format for it. Without one, `httpExchange` returns that same message as an error of the query.

- 62ade22: Show the data of a `cache-only` query that arrives in the cache after the query has started. Such a query started with `null`, and `cacheExchange` then ignored all changes until a result from the network, which a `cache-only` query never gets. It stayed `null` even after another query, a mutation or a subscription had written everything it asks for. It now stays `null` until all of its fields are cached, then gets the data and follows later changes like any other query. It still never sends a request.

  This includes data that an `optimisticResponse` writes, which such a query did not show before. If the mutation fails and the cache has no other value for some of it, the query goes back to `null`.

- 7ba48eb: Keep queries with different fetch policies apart in `dedupExchange`. It joined queries that had the same document and variables, and all of them got what the policy of the first one gave. With `cacheExchange`, a `cache-first` query that started together with a `network-only` one never received cache updates afterwards, one that started together with a `cache-only` query was never fetched, and a `network-only` query could be answered from the cache. Queries are now only joined if their `fetchPolicy` is the same too.

  Two such queries now make two requests if both need the network at the same time, for example `cache-first` without cached data and `network-only`. This also applies to a query without a `fetchPolicy` and one that sets the default explicitly, so set the default only on `cacheExchange`. The same goes for refetches after `invalidate`, and for clients without `cacheExchange`, where the policy has no other effect.

  A `cache-only` query that starts together with a query that fetches the same data, such as in a parent and its child, used to share its result and follow its updates. If the data is not cached yet, it now gets `null` first, and the data once all of it has arrived in the cache. To wait for the data instead, give both queries the same policy, for example by leaving out `fetchPolicy` on both: they then share one request.

- a306121: Keep every query updated when `dedupExchange` is used and identical queries start at different times. `dedupExchange` tracked who waits for a result by query and variables, so a query that started after the first result had arrived replaced the ones before it. With `cacheExchange`, the earlier query then stopped receiving cache updates and the later one received each update twice, which could add the same list item two times. GraphQL subscriptions had the same problem. Results now go to the operations that joined the request they belong to.

  This also fixes related cases: closing the first of several identical queries before it was sent no longer leaves the others waiting forever, closing the last one now cancels the request that was sent, and an operation with `dedup.skip` receives only its own result and is not joined by others.

  The queries and subscriptions that `dedupExchange` forwards now have a key of their own, so exchanges after it see a different `operation.key` than the ones before it.

- 9592a52: Cancel a request of `httpExchange` that replaced another one. When a query is refetched while its previous request is still running, such as after two invalidations in a row, the previous request is aborted. As it ended, it also removed the abort controller of the new request, which could then no longer be aborted: it went on after the query was unmounted, and if another refetch followed, its older response could arrive last and overwrite the newer data.

  An aborted request also no longer gives a result. When it was aborted while its response body was being read, the query showed an error like "This operation was aborted".

- 0ab15fd: Keep the previous data of a query while an object without a key lacks fields that the query selects, as for an entity. Before, the query received the object without these fields, although its type says that they are there. A query that waits also no longer receives a change that belongs to fields it does not show yet. If an object had changed its type, such a change could remove a field from the data that the query still showed.

  This changes what you see after a mutation that returns such an object with fewer fields. If a mutation adds a line to a cart and returns only its `qty`, a query that also selects the `price` no longer shows the new line, nor other changes in the list of lines, until the price arrives. Select the same fields in the mutation as in the query, for example with a shared fragment, or refetch the query after the mutation.

- 49f4e35: Let a query follow the cache when `invalidate` gave it its first data. If another query had loaded the same data before the request of the query finished, an invalidation showed it as stale. The cache did not note that the query had data then, so it ignored every change until its own result, and for good if its request failed.
- b629efa: Keep fragments working on an object without a key after the object changes. Such an object is stored inside its parent, so the data of a fragment on it is a part of the parent's data. When the object changed, the cache built its new value as if it were the root of the cache, and the query received a reference to the root instead of the fields. The fragment then looked for its fields in the root and got no answer. A changed object now has the same form as in the first result, also in lists and in optimistic updates.

  Some cases where a query received the internal form of the cache instead of its data are also fixed: a change to a list of lists, of such objects or of entities, and the rollback of an optimistic update to an object that came from `hydrate`.

- 0ab15fd: Fix lists that showed wrong items after they changed. A query receives only the added, removed and moved items of a list, and these were worked out from the previous list in the cache, even if the query showed another one. When a field such as `viewer` changed to another user, the query could show the items of both users. When a query had waited for missing fields of a new item, it could miss an item after its refetch. In these cases the query now receives the whole list. It also receives the whole list if the list is inside an item that moves in the same response, which was sent as single changes before.
- 0ab15fd: Show every change to a list with items that are not entities. The cache compared such a list only by the keys of its entities. If a list held an entity and an object without a key, a change to the object did not arrive, and items could end up in the wrong place. The same happened to an entity that replaced another in a list of lists, and to a list from which `null` was removed. A list in which the same entity occurs more than once could show its items in the wrong order, or one too many. These lists are now replaced as a whole. This does not change how a list of different entities is sent.
- 0ab15fd: Follow the entities inside an object without a key, such as the product of a cart line. After the object changed, a query kept following the entities that were inside before. Changes of a new entity did not arrive, and a change of one that had left could throw an error in Vue and Svelte.
- ccd6131: Show the latest data in the other queries when a callback of one query changes the cache while queries are being updated. If an effect of one query started an optimistic mutation as soon as its data changed, for example to mark messages as read, another query on the same data received the change of the mutation first and the older one after it. It then kept showing the old data, and a list could show an item twice. This happened in Solid with `createEffect`, in Vue with `watch` and `flush: 'sync'`, and in callbacks that listen to the client directly. The cache now sends the older change first.

  Two cases can still end on old data. If the same query is used twice and `dedupExchange` joins them, the second one can. In Vue, the query that a `watch` with `flush: 'sync'` belongs to can, if the callback changes another field that the same update also changes. The default `flush` does not have this problem.

- 9592a52: Remove the `optimisticResponse` of a mutation that is cancelled. `cacheExchange` removed it only when the mutation got a result, and a mutation that is aborted through its `signal`, or whose source is unsubscribed, never gets one. The optimistic data then stayed in the cache as if the server had confirmed it. The queries that show it now go back to the data from before, or to the optimistic data of another mutation that is still running.

  The server may have run a cancelled mutation anyway. Refetch or invalidate the data if that matters.

- c0676ec: Restore the right data when an optimistic update is rolled back. The rollback now takes only the values of that update out of the cache, and keeps the results and the other optimistic updates that were written after it. Before, it went wrong in these cases:
  - An object without a key, which is stored inside its parent. The update modified the same object that was kept for the rollback, so the optimistic values stayed after the mutation failed.
  - A field that another result wrote while the mutation was running. The rollback restored the value from before the update, and the newer value from the server was lost.
  - Two mutations that change the same field. If one sets the color of a theme and the other its size, the color stayed after the first failed. If both set a name to the same value and the first failed, the name of the second was lost.
  - A cache filled by `hydrate`. The query received an object without a key in the internal form of the cache, with keys like `color@{}`.
  - A cache that was cleared while the mutation was running. The rollback wrote the values from before into the empty cache.

- 0ab15fd: Keep all fields of an object without a key that an operation selects more than once, such as `theme { color }` next to a fragment or an inline fragment with `theme { size }`. When the object changed, the cache sent a patch for each of the selections, and the last one replaced the object with only its own fields. If the fragment came first, writing the result also lost the fields of the fragment, and the query failed because its own result was incomplete in the cache.
- 0ab15fd: Replace an object in the data of a query when it becomes another entity or an object of another type, or when the new type of the object around it has other fragments on it. The cache only sent patches for the fields that differ. A fragment on the object kept reading the previous entity, for example after the viewer changed from one user to another, and the fields of the previous type stayed in the data.
- e9e11bf: Keep the errors of the response when a field with `@required(action: THROW)` is null. A server that cannot resolve a field sends `null` for it together with an error that tells why, but the error of `@required` replaced it, so only `Required field '.user' is null` was reported and never the reason, such as `Not allowed`. The errors of the response are now reported as they are, and the error of `@required` is only reported for a response without errors.
- c5dec69: Retry the refetch of a query that was retried before. `cacheExchange` refetches an invalidated query by sending its operation again. When the query had needed retries, that operation still carried the attempt count of `retryExchange`, so the refetch started from the old count. A query that had loaded at its last attempt, or had failed at it, showed the first error of every later refetch instead of retrying it. Such a refetch now has all its attempts and starts with the shortest delay, so its error shows up only after the last attempt.

  With a custom `shouldRetry` that accepts the errors of subscriptions, the count of a subscription now starts again after each event. It was never reset, so a subscription that ran for a long time stopped being retried after a few errors, however far apart they were. `maxAttempts` now limits the attempts in a row without an event.

- 5d4351f: Apply a cache update once to a query that was retried. `retryExchange` sent the operation again without ending the failed attempt, so `cacheExchange` kept one subscription to the cache for each attempt and sent every later update that many times. A list that got a new item showed it twice after one retry. With a custom `shouldRetry`, a retried subscription received its events twice for the same reason. `retryExchange` now sends a teardown for the failed attempt right before the retry. Until then the query keeps its data and its updates. A custom exchange placed after `retryExchange` sees this teardown too. A retried subscription is closed and opened again, even if its client has reconnected by itself in the meantime.

  Retry a query whose source is subscribed to again after it was unsubscribed. `retryExchange` remembered every operation that was torn down and never forgot it, so when such a query failed, it was not retried and the error was not reported either: the query waited forever.

- c9b89d8: Never send a query `undefined` for a missing field when an optimistic update ends. If a query shows a field that only the optimistic response had, the cache has no value for this field once the update is taken back. The query then received `undefined` for it, although its type says that the field is there. With an empty cache a query could show `{ user: {} }` for good, and a list could keep empty items even after the mutation succeeded.
  - If the mutation succeeds, a query goes from the optimistic data straight to the data of the server, in one update. If the result lacks a field that the query needs, a query that was complete before the mutation returns to its data from before, without a request. A query that only the optimistic response had completed requests its data.
  - If the mutation fails, a query that lost a field because of it requests its data from the server again. Until the answer arrives it still shows the rejected optimistic data, with `metadata.cache.stale` set to `true`. If this request fails as well, the rejected data stays, now with the error and no longer marked as stale, and the query does not try again by itself.
  - A `cache-only` query never sends a request, so its data goes back to `null` where another query would request it.

  A list of fragments with an item that is not in the cache stays `null` until every item has been there, and then shows all of them and follows their changes. Before, a change to one of the other items threw an error, or replaced the list with an object that had only the changed field. An error thrown there also kept the queries after the list from being updated. This could already happen without an optimistic update.

  A query that already waits for another field when the mutation fails is not covered. It keeps the data it shows, which can include rejected values, until that field arrives. A query can also keep rejected values if the callback of another query throws an error while the mutation fails. And a list of fragments that still waits for one item can show a rejected value of another: if an optimistic update supplies the first item and fails, and the second item arrives after that, the list shows both. Nothing changes for a query that lost no data, or for one with `network-only`, which does not follow the cache.

- 8063a39: Keep all fields of an object while its query waits. A query can select an object twice, directly and in a fragment on one type of the object around it, such as `owner { badge { label } }` next to `... on Light { owner { badge { level } } }`. If the outer object became another type and the query waited for a field of that type, it still showed the previous one. A change to the `label` then replaced the `badge` with only the fields of the direct selection, so the `level` disappeared.
- b2e072f: Wait before subscribing again after a subscription fails. `subscriptionExchange` subscribed again immediately after every error, so a subscription that failed each time, for example because the server rejects it, sent requests without a pause. If the client failed without waiting for the network, such as when a `headers` function throws, the page froze. The first new attempt now comes after 1 second, and the delay doubles with each error in a row up to 30 seconds. An event from the server resets it. As before, every error reaches `onError`, and there is no limit on the number of attempts.

  Recovering can take longer than before. After a longer outage, it can take up to 30 seconds once the server is back. If the client is set to `retryAttempts: 0`, a single lost connection now costs a second. By default, `graphql-sse` and `graphql-ws` retry a connection that was lost on their own first, but `graphql-ws` reports one that can't be opened, such as when the server is down, at once.

  This also fixes a connection that could stay open. After an error, the attempt that failed was never unsubscribed from, and `graphql-ws` kept counting it as in use. If a connection had failed once, its WebSocket stayed open even after the last subscription was closed. A failed attempt is now unsubscribed from right after its error.

## 0.9.2

### Patch Changes

- d35ea5e: Transform custom scalars in every value that passes through the cache. A query or fragment that already has data receives later cache changes as patches, and only whole results were parsed, so a scalar that another operation changed reached the component as the raw value. Parsing also modified the data in place, which the cache keeps to compute later patches, so a change to another field could send the raw value of an unchanged scalar. Patches are now parsed, and data is copied where it changes.

  An `optimisticResponse` is now serialized before it is written to the cache. Its parsed scalars were stored as they were, and parsed a second time when they were read.

  The data of a fragment on a list is now parsed. It was never parsed, because the data is a list and not an object.

  Two cases where a value was parsed twice are also fixed: a fragment on an object that is not an entity, and a result that `dedupExchange` gives to several operations. A change inside a scalar whose value is an object now replaces the whole scalar.

## 0.9.1

### Patch Changes

- 8c105c5: Check `@required` again when the cache changes. A query or fragment that already has data receives later cache changes as patches, and only whole results were checked, so a `@required` field that another query or mutation set to null reached the component as null although its type is non-null. Such a change now leaves the previous data in place, with an error on the query, or nulls the nearest nullable parent with `action: CASCADE`. When the field has a value again, the current data is sent. This also fixes `CASCADE` inside a list that is not at the root, which left the item in place instead of replacing it with null, and `CASCADE` modifying data that the cache still uses.

## 0.9.0

### Minor Changes

- a14b384: Accept a function as the `headers` of `httpExchange`. It is called each time a request is sent and may return a promise, so a header that changes while the client is in use, such as an access token, no longer needs a `fetch` of your own. This also fixes headers given in the other forms the option accepts: a `Headers` object was dropped, an array of pairs was sent with its indexes as names, and an `accept` or `content-type` written in lowercase was added to the default value instead of replacing it. A custom `fetch` now receives the headers as a `Headers` object.

## 0.8.3

### Patch Changes

- b3f01e1: Stop the cache from storing the data of a result that has errors. A field that failed is `null` in the response, and the cache stored it like a field that is really `null`: a refetch that failed in part blanked what was on screen, and other queries over the same entity read the `null` as its value. The result still reaches the caller with its data and errors.
- e144565: Read the GraphQL errors of a response with an error status. The HTTP exchange dropped the body of every such response, so a request the server rejected, such as one with an invalid variable, only gave `HTTP 400`. It now sends `Accept: application/graphql-response+json, application/json;q=0.9` and reads the body whatever the status is when the server answers with `application/graphql-response+json`.

## 0.8.2

### Patch Changes

- Updated dependencies [98267f1]
  - @mearie/shared@0.6.0

## 0.8.1

### Patch Changes

- f19aa6e: Report normalized values (entity links, not raw response objects) to the change accessor when a nested selection field transitions from null, so the transition is classified as a structural change and subscriptions re-trace. Previously a null → entity link write notified watchers once with the new data — the change carried the pre-normalization raw object, which is not an entity link, so it took the scalar path — but the re-trace that registers cursors for the newly linked entity's fields never ran. Every watcher materialized while the link was still null stayed permanently silent to subsequent field changes on that entity until a refetch or resubscribe. The same asymmetry also stored raw objects in the optimistic rollback stack. This aligns the null-transition path with the link-replacement path fixed in #151.

## 0.8.0

### Minor Changes

- 49aae91: Enforce data ownership across variable changes in query, subscription and fragment hooks.

  Every result now belongs to exactly one operation key — the document plus its variables — and a hook only ever exposes values belonging to the key it is currently observing. Previously a query or subscription kept exposing the previous variables' `data` after `variables` changed, with `loading` catching up one flush later or, on synchronous cache hits, never observably at all; consumers could read data that did not belong to the current variables and had no way to detect it, so combining `data` and `loading` correctly was impossible. `data`, `error` and `metadata` are now derived from `(state, current key, skip)` rather than stored as independent imperative cells, so a key change releases all three in the same reactive moment `loading` becomes `true` — the reset is atomic by construction, and a late response for superseded variables can never be attributed to the current ones.

  Query and subscription results gain a `previousData` field. It holds the last non-`undefined` data from a prior key, skipping keys that ended without data — so it is not necessarily the variables you used immediately before, and if you return to a set of variables you used earlier it can carry that earlier result for the key you are on now. Read `data ?? previousData` to keep the current view on screen while the next one loads.

  The `Query` and `DefinedQuery` unions are widened to match: the `loading: true` arm now carries `data` (`DataOf<T> | undefined`, or `DataOf<T>` for `DefinedQuery`) and `error: AggregatedError | undefined`, and every arm gains `previousData`. This makes the types honest about `refetch()`, which keeps the current result — and any retained error — visible while it revalidates. Narrow on the field you actually need (`if (error)`, `if (data)`) rather than treating `loading: true` as proof that both are absent.

  Under `skip: true` a key change still releases the held result, but nothing executes and `loading` stays `false`. Subscriptions no longer report a stale `loading: true` after `skip` flips mid-flight.

  `initialData` is re-evaluated and attributed to the new key whenever variables change, including under `skip`. A seeded query therefore swaps atomically from the old value to the new one with no intermediate `undefined`, and `loading` stays `false` while the result is confirmed in the background. Because `initialData` must correspond to the current variables, reusing one `initialData` object across two different sets of variables logs a warning in development.

  Fragment hooks are keyed by ref identity — the ref's storage key plus that fragment's own arguments — falling back to ref content only when the ref carries no storage key. Immutable query data hands down a fresh ref object on any parent change; identity keying means those no longer force a resubscription, while a genuine ref transition resolves for the very reader that sees it (a render or derivation whose key no longer matches the emission reads through to the cache) instead of arriving one frame late. Ref transitions are atomic in the same sense as variable changes, and the synchronous initial-load contract is unchanged. React's `useFragment` moves off `useSyncExternalStore` to render-phase derivation, which is what makes the atomic ref transition possible there; its concurrent-rendering tearing guarantee no longer applies. One behavior change follows from the contract: a ref transition to an entity absent from the cache now throws `Fragment data not found` on read, where the hook previously kept serving the prior entity's data. The hook has no data it is allowed to serve, so the throw is deliberate rather than incidental.

  Subscriptions replace `data` wholesale on every event and never merge events into an accumulated value — collect history yourself in `onData` if you need it. `loading: true` means no event has arrived for the current variables yet, not that a request is in flight, so a stream that stays quiet after opening keeps reporting `loading: true`. `onData` and `onError` fire only on real emissions from the server; releasing `data` on a variables change is not an emission and never invokes either.

  `applyPatchesImmutable` and `applyPatchesMutable` are now generic over the target type and return `T | null | undefined`, so a root-level `set` patch that replaces the root is representable, and the observer passes a `null` emission through to `previousData` instead of reading it as "no data". No cache path currently reachable produces a root-null patch — these arms close a latent hole in the type and the derivation, not a user-visible bug.

  Re-execution is scoped to an explicit dependency set in every binding, each entry compared by value: query hooks depend on the observer key, `skip` and the `fetchPolicy` value; subscription hooks on the key and `skip`; fragment hooks on the key alone. Other reactive values read inside the `variables` or options thunks are read untracked at execution time and no longer re-trigger the operation, and passing a fresh object literal for unchanged variables no longer re-executes either. React's dependency arrays additionally carry the client and the artifact object, so a changed `ClientProvider` value re-executes there; the other bindings capture the client once at setup.

  The state machine itself lives in `@mearie/core`, which now exports the observer primitives (`computeObserverKey`, `initObserverState`, `beginFetch`, `acceptResult`, `acceptInitialData`, `trackInitialData`, `reduceObserverResult`, `reduceFragmentResult`, `deriveObserverView`, `readRefIdentity` and the accompanying types). All four bindings are thin shells over it, so the contract is identical everywhere while each keeps its native grain: Svelte `$state` + `$derived` + `$effect.pre`, React `useState` with render-phase derivation plus an isomorphic layout effect, Vue `shallowRef` + `computed` + an immediate pre-flush `watch` over enumerated sources, Solid `createStore`/`reconcile` + `createMemo` + `createComputed`. Fine-grained propagation is preserved in Svelte, Vue and Solid — per-field derived values mean a commit only wakes readers of the fields that actually changed; React keeps its component-level re-render model. In Solid's `createQuery`, `previousData` becomes a structural snapshot once the new key produces a result, because `reconcile` rewrites the previously committed node in place; `createSubscription` uses a plain signal rather than a store, since an event stream has no leaf-level granularity to preserve, so its `previousData` is carried by reference.

  If you relied on the old behavior of keeping previous data visible while the next variables load, switch to `data ?? previousData`.

### Patch Changes

- ec201c7: Fix the dev-only initialData reuse warning's environment guard so core compiles under non-node tsconfigs. The framework packages type-check core's source through their development exports, and the bare `process` global reference broke `@mearie/svelte`'s build tsconfig (no `@types/node`). The guard now reads `process` via `globalThis`, which is type-neutral and runtime-safe in browsers; behavior is unchanged in every real environment (disabled without a `process` global or under `NODE_ENV=production`, enabled in development).

## 0.7.0

### Minor Changes

- 17eca5d: Add alternative query API based on TypeScript DSL. Compared to the existing template-string-based API, the alternative API provides real-time output type inference without codegen process.

### Patch Changes

- 7975124: Notify subscribers when a singular entity link field is replaced by a different entity. Previously, for fields with sub-selections where both the old and new values were non-null, normalize skipped the accessor callback whenever the normalized value was an entity link — so replacing the link updated storage silently: no field change was recorded, structural patches never reached subscribers, and the stale flag set by invalidate was never cleared. Arrays of links and null transitions were unaffected, which is why only singular link swaps were broken. The accessor is now always invoked for non-null nested selection writes; the equality guards in writeQuery/writeOptimistic already suppress spurious change records.
- a882622: Refetch stale queries after invalidation even when the cached query is partial. The cache exchange decided whether to refetch by re-reading the query and checking the derived stale flag, but readQuery returns { data: null, stale: false } for partial results — so once a subscribed query became unreadable from cache (e.g. a link was rewritten to an entity with fewer cached fields), invalidate could never trigger a refetch, which is exactly when the network is needed most. The stale notification listener now consults the subscription's own stale flag via cache.isStale and refetches regardless of readability, emitting the cached data alongside only when it is still complete.
- 8d41089: Re-register subscription cursors when a stalled (partially cached) query is re-traced after a write that still leaves it incomplete. Previously only the complete branch of the stalled-subscription check refreshed the cursor registry — the structural-change path already refreshes unconditionally — so a subscription that started out partial kept its initial shallow cursors. Dependencies on deeper fields were invisible to invalidate, and the stale notification never reached the subscription until it happened to become complete.
- d51b495: Implement per-operation query fetch policies. Query options now carry `fetchPolicy` into operation metadata, and `cacheExchange` respects operation-level overrides before falling back to its configured default.
- Updated dependencies [17eca5d]
  - @mearie/shared@0.5.0

## 0.6.7

### Patch Changes

- f90f1a9: Fix `cache.invalidate()` to invalidate all argument variants when `$args` is omitted. Previously, `invalidate({__typename: 'Query', $field: 'notes'})` only matched the no-args entry (`notes@{}`), missing queries like `notes(limit: 20)`. Now omitting `$args` correctly uses prefix matching to invalidate every cached variant of the field regardless of arguments.

## 0.6.6

### Patch Changes

- d879830: Add `signal` option to `QueryOptions` and `MutationOptions` for cancelling in-flight operations via `AbortController`. When a signal aborts, the operation stream completes and a teardown event is sent to exchanges for proper cleanup. The promise-based `query()` and `mutation()` methods throw `signal.reason` on abort.

  Also fixes `takeUntil` to complete downstream before unsubscribing from the source, matching RxJS semantics. This ensures `finalize` callbacks (like teardown dispatch) run while the upstream is still active.

## 0.6.5

### Patch Changes

- c9e062a: Use deep merge in `cache.hydrate()` to preserve existing embedded object fields that are not present in the incoming snapshot.
- d56d7c7: Fix race condition in dedupExchange where `delay(0)` allowed torn-down operations to leak through to downstream exchanges, causing duplicate cache subscriptions and double patch delivery.
- 0b1c58b: Skip redundant `set` patches for newly splice-inserted items in entity array diffs.
- 2a66735: Deduplicate accessor calls in `normalize` when the same entity field is encountered multiple times with identical values during a single normalization pass.
- ae778c4: fix(cache): preserve root-level embedded object fields across partial query writes

## 0.6.4

### Patch Changes

- 5c8640d: Fix embedded object patches losing unaffected fields during partial updates

  When a mutation returned a subset of an embedded object's fields (e.g. `usage { current }` without `limit`), the generated subscriber patch would replace the entire embedded object, dropping fields that weren't part of the mutation response. Now `processScalarChanges` reads the post-merge value from storage, ensuring patches include all fields.

- aba3afe: fix(cache): denormalize embedded object arrays in scalar patches
- 6167b22: Support `@skip` and `@include` directives in type generation and normalized cache
  - **Type generation**: Fields with `@skip` or `@include` directives are now generated as optional properties in TypeScript types, since they may be absent from the response. No-op cases (`@skip(if: false)`, `@include(if: true)`) are correctly detected and left non-optional.
  - **Normalized cache**: `denormalize`, `normalize`, and `traceSelections` now evaluate `@skip`/`@include` directive conditions against variables. Skipped fields are excluded from cache reads/writes, preserving previously cached values and avoiding false partial results.

## 0.6.3

### Patch Changes

- ce331e8: fix(cache): prevent scalar patches from crossing FragmentSpread boundaries

  Scalar changes to entity fields inside a FragmentSpread produced patches with paths invalid for the parent query subscription's denormalized data, causing a `TypeError: Cannot read properties of undefined` crash at runtime.

  Introduces a `dependency: 'direct' | 'transitive'` discriminator on `CursorEntry` so that `processScalarChanges` skips transitive cursors propagated through FragmentSpread boundaries. Transitive cursors still participate in invalidation and structural change detection.

## 0.6.2

### Patch Changes

- deb8154: fix(core): prevent downstream exceptions from killing subscription transport

  Wrap `observer.next()` in the subscription exchange's next handler with try-catch to prevent downstream exceptions (e.g., cache patch errors) from propagating back into the transport client and killing the WebSocket connection. Caught exceptions are re-emitted as `ExchangeError` results so `onError` callbacks are still invoked. Also adds automatic re-subscribe on transport errors with teardown support.

- adfa1a5: refactor(cache): rewrite normalized cache with flat cursor map architecture

  Replace tree-based dependency tracking with a flat CursorRegistry and separate trace/diff pipeline. Introduces `traceSelections` for cursor registration and denormalization, `diffSnapshots` for identity-aware patch generation, and a CoW OptimisticStack for layered optimistic updates.

## 0.6.1

### Patch Changes

- c5cbd35: fix(cache): denormalize embedded type values in patch output

  Patch values for embedded types (non-entity objects without IDs) were exposing internal storage keys (e.g. `additions@{}`) instead of user-facing field names (e.g. `additions`). This occurred because the scalar change path in `generatePatches` passed raw normalized values directly without denormalization.

## 0.6.0

### Minor Changes

- bf327e2: feat(cache): patch-based fine-grained reactivity

  Replace the "full denormalize on every change" model with a patch-based update system. The cache now emits targeted `Patch` mutations instead of triggering a full re-denormalize, enabling field-level reactivity in Solid, Svelte, and Vue.

  **New exports from `@mearie/core`:**
  - `Patch` — union type describing a targeted cache mutation (`set`, `splice`, `swap`)
  - `PropertyPath` — path into a denormalized result tree (`(string | number)[]`)
  - `setPath(obj, path, value)` — sets a value at a path in a nested object
  - `getPath(obj, path)` — reads a value at a path from a nested object

  **Framework binding changes:**
  - **Solid**: switches from `createSignal` to `createStore`, enabling fine-grained property-level reactivity
  - **Svelte 5**: switches from `$state.raw` to `$state` (deep proxy), enabling fine-grained reactivity
  - **Vue**: wraps data in `reactive()` for deep dependency tracking
  - **React**: applies patches via shallow-copy path traversal (`applyPatchesImmutable`) instead of full replacement

  **Performance improvements:**
  - Microtask batching removed — patch delivery is now synchronous
  - Scalar field changes are O(1) per patch instead of O(query size)
  - Entity reference changes trigger partial re-denormalize only for the affected subtree
  - List changes use keyed diff (common prefix/suffix + selection-sort swaps) to minimize reactive notifications

### Patch Changes

- 499dc8d: fix(cache): mask root-level fragment spreads and propagate variables

  Root-level fragment spreads on the Query type are now properly masked with `FragmentRefKey` instead of being inlined. Fragment variables are always propagated to fragment refs, even when no explicit fragment arguments are defined, ensuring correct field resolution for variable-dependent selections.

## 0.5.2

### Patch Changes

- 1d541c5: Fix normalized cache incorrectly deep-merging object-valued scalar fields (e.g. JSON scalars) instead of atomically replacing them
- 93b52da: Infer `__typename` from field selection type during normalization, fixing optimistic responses that omit `__typename` from being silently ignored by the normalized cache

## 0.5.1

### Patch Changes

- 97b17bc: Fix cache normalization overwriting existing entity links when entity key fields are missing, and support aliased `__typename` fields during entity resolution

## 0.5.0

### Minor Changes

- cacc553: feat(native,shared,core): add client-only fragment arguments support

  Fragments can now declare parameters and accept arguments at spread sites, following the GraphQL spec PR #1081 semantics. Arguments are compiled away at codegen time — no changes to the server query — and bound automatically at runtime via fragment refs.

  Parser and AST accept `fragment Foo($x: Int! = 1) on Bar { ... }` definitions and `...Foo(x: 42)` spreads. Validation enforces all 9 spec rules (argument names, required args, uniqueness, scoping, type compatibility, etc.). The transformation pipeline strips variable definitions and spread arguments from operation bodies sent to the server.

  At runtime, fragment spread arguments are resolved during denormalization and stored on fragment refs as `__fragmentVars`. `readFragment` and `subscribeFragment` use these vars to compute correct cache field keys, with zero API surface changes — `useFragment` works as before.

### Patch Changes

- eb98bb5: fix(core): emit error instead of hanging when cache remains partial after network response
- f36f49a: fix(core): store entity-typed objects without key fields as inline objects instead of skipping

  When normalizing a union/interface field where the actual type is an entity in the schema but key fields are missing from the response (e.g., `node { __typename ... on Post { id, title } }` returning `{ __typename: "Folder" }`), the normalizer previously returned `SKIP`, silently dropping the field from the cache. This caused `readQuery` to report the result as partial, and the cache exchange would never emit a result.

  Now, such objects are stored as inline (non-normalized) objects, preserving the data as returned by the server.

- 1259c13: feat(core): add optimistic update support for mutations

  Mutations can now include an `optimisticResponse` in metadata to immediately reflect expected changes in the cache before the network response arrives. On success, the optimistic data is replaced with the actual server response; on error, the cache rolls back to its previous state.

  Usage:

  ```ts
  await execute(variables, {
    metadata: {
      cache: {
        optimisticResponse: { updateUser: { __typename: 'User', id: '1', name: 'Alice' } },
      },
    },
  });
  ```

  - `OperationMetadataMap` and `MutationOptions` are now generic, enabling type-safe `optimisticResponse` tied to `DataOf<T>`
  - Cache uses independent optimistic layers per mutation for correct concurrent handling
  - Framework bindings (React, Vue, Solid, Svelte) propagate the generic to their mutation option types

- Updated dependencies [cacc553]
  - @mearie/shared@0.4.0

## 0.4.0

### Minor Changes

- c5af823: Type-safe `cache.invalidate()` with schema-aware key fields and field names
  - **Breaking:** `invalidate()` now uses actual entity key field names instead of a generic `id` property. Entities with `keyFields: ["_id"]` now require `{ __typename: 'User', _id: '123' }` instead of `{ __typename: 'User', id: '123' }`. Composite keys are spread directly: `{ __typename: 'Comment', postId: '1', commentId: '2' }`.
  - **Breaking:** `field` and `args` properties renamed to `$field` and `$args` to avoid conflicts with GraphQL field identifiers.
  - `InvalidateTarget` is now generic over `SchemaMeta`, providing compile-time validation of `__typename`, key field names, and `$field` values.
  - `CacheOperations` and `ExchangeExtensionMap` are now generic over `SchemaMeta`, flowing schema type information from `Client<TMeta>` through `extension('cache')`.
  - `SchemaMeta` extended with phantom type properties (`' $entityTypes'`, `' $queryFields'`) carrying entity key field types and query field names.
  - Codegen now emits `entities` and `queryFields` metadata in the `$Schema` type declaration, enabling end-to-end type safety from schema to `invalidate()` calls.

### Patch Changes

- Updated dependencies [c5af823]
  - @mearie/shared@0.3.0

## 0.3.0

### Minor Changes

- c7f0cea: Replace destructive cache invalidation with stale-marking strategy
  - `invalidate()` now marks cache entries as stale instead of deleting them, preserving data for display during refetch
  - `readQuery()`, `readFragment()`, and `readFragments()` return `{ data, stale }` instead of raw data, where `stale` indicates whether any accessed field or entity has been invalidated
  - `writeQuery()` clears stale markers for written fields and notifies subscribers even when data values are unchanged
  - Add `OperationResultMetadataMap` type augmentation interface for exchange-specific result metadata
  - Cache exchange emits stale results via `result.metadata.cache.stale` using the new `OperationResultMetadataMap` augmentation, replacing the previous top-level `stale` field on `OperationResult`
  - `subscribeQuery()` now tracks dependencies through `FragmentSpread` selections, ensuring invalidation of fragment-referenced entities correctly notifies query subscribers

### Patch Changes

- 1b248b5: Add snapshot release support
- Updated dependencies [1b248b5]
  - @mearie/shared@0.2.2

## 0.2.4

### Patch Changes

- 16eeca9: Fix cache invalidation behavior for query and fragment subscriptions.

  When invalidating an entity, the cache now notifies query subscribers that depend on links to that entity (including fragment-only query selections), so query refetch is triggered correctly. During invalidation/refetch, previously resolved query and fragment results are kept as stale data instead of emitting transient `null` values.

## 0.2.3

### Patch Changes

- 0295683: fix(core): dedup exchange blocking late subscribers to resolved queries

  When a new subscriber arrived for a dedupKey whose result had already been
  delivered, the dedup exchange incorrectly treated it as in-flight and never
  forwarded the request. Added a `resolved` Set to track keys that have
  delivered results, so resolved keys are no longer considered in-flight.

- 67df131: fix(core): include operationName in HTTP and subscription requests

  `httpExchange` and `subscriptionExchange` were omitting `operationName` from
  request payloads. Added `operationName` field using `artifact.name` to both
  exchanges to comply with the GraphQL over HTTP spec.

## 0.2.2

### Patch Changes

- 293d42f: fix(core): use deep merge for entity storage writes during normalization

  Entity storage writes used shallow object spread (`{ ...existing, ...fields }`),
  which caused nested non-entity objects to lose fields when selected at different
  fragment levels. For example, a direct field selecting `stats { fieldA }` and a
  fragment selecting `stats { fieldA fieldB }` would result in only `fieldA` being
  stored. Replaced with `mergeFields` to preserve all fields across selections.

## 0.2.1

### Patch Changes

- f391689: fix: correct publishConfig exports to match tsdown output extensions

  `tsdown` outputs `.mjs`/`.cjs` files with `.d.mts`/`.d.cts` type declarations,
  but `publishConfig.exports` was referencing `.js`/`.d.ts` files that do not exist.
  TypeScript with `moduleResolution: bundler` follows the `exports` field directly,
  so it failed to resolve types for all published packages.

  Updated all `publishConfig.exports` to use nested `import`/`require` conditions
  with the correct `.mjs`/`.d.mts` and `.cjs`/`.d.cts` extensions respectively.

- Updated dependencies [f391689]
  - @mearie/shared@0.2.1

## 0.2.0

### Minor Changes

- 02eca8a: feat(core): add cache extract/hydrate and client maybeExtension

  `cacheExchange` now exposes `extract()` and `hydrate()` on its extension,
  allowing the normalized cache to be serialized to a plain object and later
  restored—useful for SSR hydration. The opaque `CacheSnapshot` type is
  exported from `@mearie/core`.

  `Client` gains a `maybeExtension()` method that returns the extension or
  `undefined` (rather than throwing) when the exchange is not present.

- 27565e9: feat(core): add operation metadata passthrough and subscription transport routing

  Add `metadata` field to `QueryOptions`, `MutationOptions`, `SubscriptionOptions`,
  and `FragmentOptions`, allowing users to pass exchange-specific metadata at
  execution time. The metadata is forwarded through `createOperation` into the
  operation object consumed by the exchange pipeline.

  The `subscriptionExchange` now accepts `metadata.subscription.transport: true`
  to route query/mutation operations through the subscription transport (e.g.
  graphql-ws, graphql-sse) instead of the default HTTP exchange.

- 9fbbcd3: feat(cache): add structural sharing to preserve referential identity

  `readQuery`, `readFragment`, and `readFragments` now use `replaceEqualDeep`
  to compare new denormalized results against the previous read. Unchanged
  subtrees keep their original object references, preventing unnecessary
  reactive updates in consumer frameworks.
  - Added `replaceEqualDeep` utility for recursive structural sharing
  - Cache `extract()` / `hydrate()` now includes memoized results so
    SSR-hydrated reads return stable references from the first read
  - Svelte bindings use `$state.raw` for query/subscription data to
    ensure reference-equal values skip signal updates

- b1b67f8: Introduce exchange extension system with named exchanges. All exchanges now return `{ name, io }` objects instead of bare `ExchangeIO` functions, enabling exchanges to expose public APIs via extensions.
- f1e23f5: Add `initialData` support to `QueryOptions` and framework bindings.
- f68fb70: Add cache invalidation support.
- be4719c: Add `FragmentList` type and array overload to fragment composables. `createFragment`/`useFragment` now accept an array of fragment references and return `FragmentList<T>` with a `data: DataOf<T>[]` field.
- 3a476ab: Add promise-based `query()` and `mutation()` methods to `Client` for simpler one-shot operations without manual stream handling.
- d7a08a9: Support custom fetch function in `httpExchange`.
- ccfabf9: Add `@required` directive support with `THROW` and `CASCADE` actions for client-side null handling. `THROW` throws `RequiredFieldError` when a required field is null; `CASCADE` propagates null to the nearest nullable ancestor.

### Patch Changes

- 0d8e311: fix(core): merge cache arrays element-wise in mergeFields

  Arrays in the normalized cache were always overwritten last-write-wins. Now
  they are merged element-by-element so that partial fragment selections (e.g.
  `sites { id }` alongside `sites { id name }`) retain sub-object fields from
  all selections rather than discarding them.

- 73f1cb1: fix(core): propagate error-only query results through cacheExchange

  When a cache-first query received an error response with no data (`data: null, errors: [...]`), the `forward$` filter silently discarded the result (intended only for successful responses to be read from cache). Since no data was written to cache, the `cache$` subscription never fired either, causing the error to be completely lost. Queries would hang indefinitely without emitting an error.

  Allow results with errors to pass through the `forward$` filter regardless of fetch policy.

- 4b59e1a: fix(core): merge duplicate field selections instead of overwriting

  When the same field key appeared multiple times in a query's selections (e.g., once via a `FragmentSpread` and once as a direct `Field` selection), the direct `Field` selection would overwrite the value previously merged from the fragment spread. This caused fields populated by fragment spreads to be silently dropped.

  For example, if a fragment spread merges a field with richer sub-selections, and a subsequent direct field selection for the same key has fewer sub-selections, the richer data from the fragment spread would be lost.

  Fixed by merging into the existing value when the same field alias already exists in `fields`, consistent with how `FragmentSpread` and `InlineFragment` selections are handled.

- bb435e0: Fix fragment cache collision where different fragments for the same entity overwrote each other's data when selecting the same nested object field with different sub-fields
- 1c59688: fix(core): use deep merge for fragment spread fields in scalar parsing and required validation

  Fragment spreads that select the same nested object field with fewer sub-selections (e.g., a root-level fragment selecting `me { id }` when the direct field selects `me { id, name, email, sites, ... }`) would overwrite the full object due to `Object.assign` performing a shallow merge. This caused fields like `sites`, `name`, and `email` to be lost from the query result.

  Replaced `Object.assign` with a recursive `deepAssign` that merges objects field-by-field and arrays element-by-element, preserving all fields from both direct selections and fragment spreads.

- b8ffb3b: fix(core): skip normalization for entities with incomplete keys and detect inline field changes

  Entities whose key fields are `undefined`, `null`, or only partially present
  are now skipped during normalization instead of being stored under an empty
  or partial cache key (e.g. `User:` or `Comment:post-1:`), preventing
  orphaned records from accumulating in the cache.

  Inline (non-entity) field values such as scalar arrays are now compared with
  a deep equality check after normalization. Subscriptions are notified
  whenever the stored value changes, including cases such as array reordering
  that previously went undetected.

- 995e413: fix(core): fix required validation for multiple fragments selecting same object field

  The same structural bug as in scalar parsing existed in `validateRequired`:
  when two fragment spreads selected the same object field with different
  `@required` sub-fields, the `validated` Set caused all but the first
  fragment's sub-fields to be skipped without checking their `@required`
  constraints.

  Applied the same `WeakMap<object, Set<string>>` fix: object fields are always
  recursed into without parent-level tracking, while leaf field validation is
  deduplicated per object instance.

- b9a5b20: fix(core): fix scalar parsing for multiple fragments selecting same object field

  When two or more fragment spreads both selected the same object field but with
  different sub-fields (e.g. Fragment1 selecting `user { createdAt }` and
  Fragment2 selecting `user { updatedAt }`), the `parsed` Set at the parent
  level caused the second fragment's sub-fields to be skipped entirely, leaving
  scalar values (such as DateTime) un-transformed.

  Fixed by switching from a flat `Set<string>` to a `WeakMap<object, Set<string>>`
  that tracks parsed fields per object instance. Object fields are no longer
  added to the parent's tracking set; only scalar leaf fields are, so subsequent
  fragments can recurse into the same object and process their own sub-fields.

- Updated dependencies [7a7f7d6]
- Updated dependencies [ccfabf9]
  - @mearie/shared@0.2.0

## 0.1.2

### Patch Changes

- bcdaaf5: fix(core): tsdown build output path for stream entry point

## 0.1.0

### Minor Changes

- cf2f4e0: Version packages

### Patch Changes

- Updated dependencies [cf2f4e0]
  - @mearie/shared@0.1.0
