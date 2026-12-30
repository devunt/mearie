---
'@mearie/core': patch
---

Tell apart variables and field arguments that differ only in a date. The keys of queries, requests and cached fields were built from the own properties of a value, and a `Date` has none, so all dates gave the same key. A query did not run again when only a date changed. Without a transformer for the scalar, it could also get the cached data or the response of a query for another date. A value with a `toJSON` method, such as a `Date` or a `Temporal` object, is now represented in the key by what that method returns, which is also what `JSON.stringify` sends to the server.

**React: check for dates that are created while rendering.** With `{ now: new Date() }` as the variables, every render now has new variables, as it already did with `new Date().toISOString()`. `useQuery` and `useSubscription` then start again after every render: the data never arrives, requests go out without end, or React stops with "Maximum update depth exceeded". This also applies if the transformer of the scalar only sends the day, because the key is made from the date itself. Keep such a date in a state or a memo, for example `useMemo(() => new Date(), [])`.
