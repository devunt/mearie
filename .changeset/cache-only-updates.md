---
'@mearie/core': patch
---

Show the data of a `cache-only` query that arrives in the cache after the query has started. Such a query started with `null`, and `cacheExchange` then ignored all changes until a result from the network, which a `cache-only` query never gets. It stayed `null` even after another query, a mutation or a subscription had written everything it asks for. It now stays `null` until all of its fields are cached, then gets the data and follows later changes like any other query. It still never sends a request.

This includes data that an `optimisticResponse` writes, which such a query did not show before. If the mutation fails and the cache has no other value for some of it, the query goes back to `null`.
