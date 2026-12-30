---
'@mearie/core': patch
---

Never show broken data when an optimistic update ends. If a query shows a field that only the optimistic response had, the cache has no value for this field once the update is taken back. The query then received `undefined` for it, although its type says that the field is there. With an empty cache a query could show `{ user: {} }` for good, and a list could keep empty items even after the mutation succeeded.

- If the mutation succeeds, a query goes from the optimistic data straight to the data of the server, in one update. If the result lacks a field that the query needs, the query requests it.
- If the mutation fails, a query that lost data requests it from the server again. Until the answer arrives it keeps the previous data, with `metadata.cache.stale` set to `true`. If this request fails as well, the query gets the error and does not try again by itself.
- A `cache-only` query never sends a request, so its data goes back to `null`.

Nothing changes for a query that lost no data. A query with `network-only` does not follow the cache, so this does not affect it.
