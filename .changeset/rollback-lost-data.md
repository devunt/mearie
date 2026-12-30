---
'@mearie/core': patch
---

Never send a query `undefined` for a missing field when an optimistic update ends. If a query shows a field that only the optimistic response had, the cache has no value for this field once the update is taken back. The query then received `undefined` for it, although its type says that the field is there. With an empty cache a query could show `{ user: {} }` for good, and a list could keep empty items even after the mutation succeeded.

- If the mutation succeeds, a query goes from the optimistic data straight to the data of the server, in one update. If the result lacks a field that the query needs, a query that was complete before the mutation returns to its data from before, without a request. A query that only the optimistic response had completed requests its data.
- If the mutation fails, a query that lost a field because of it requests its data from the server again. Until the answer arrives it still shows the rejected optimistic data, with `metadata.cache.stale` set to `true`. If this request fails as well, the rejected data stays, now with the error and no longer marked as stale, and the query does not try again by itself.
- A `cache-only` query never sends a request, so its data goes back to `null` where another query would request it.

A query that already waits for another field when the mutation fails is not covered. It keeps the data it shows, which can include rejected values, until that field arrives. Nothing changes for a query that lost no data, or for one with `network-only`, which does not follow the cache.
