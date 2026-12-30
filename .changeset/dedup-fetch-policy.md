---
'@mearie/core': patch
---

Keep queries with different fetch policies apart in `dedupExchange`. It joined queries that had the same document and variables, and all of them got what the policy of the first one gave. With `cacheExchange`, a `cache-first` query that started together with a `network-only` one never received cache updates afterwards, one that started together with a `cache-only` query was never fetched, and a `network-only` query could be answered from the cache. Queries are now only joined if their `fetchPolicy` is the same too.

Two such queries now make two requests if both need the network at the same time, for example `cache-first` without cached data and `network-only`. This also applies to a query without a `fetchPolicy` and one that sets the default explicitly, so set the default only on `cacheExchange`. The same goes for refetches after `invalidate`, and for clients without `cacheExchange`, where the policy has no other effect.

A `cache-only` query that starts together with a query that fetches the same data, such as in a parent and its child, used to share its result and follow its updates. If the data is not cached yet, it now gets `null` and stays `null`, also after the data has arrived and after later mutations, until it runs again. Give both queries the same policy instead, for example by leaving out `fetchPolicy` on both: they then share one request and both follow the cache.
