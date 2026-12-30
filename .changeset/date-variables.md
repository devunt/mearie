---
'@mearie/core': patch
---

Tell apart variables and field arguments that differ only in a date. The keys of queries, requests and cached fields were built from the own properties of a value, and a `Date` has none, so all dates gave the same key. A query did not run again when only a date changed. Without a transformer for the scalar, it could also get the cached data or the response of a query for another date. A value with a `toJSON` method, such as a `Date` or a `Temporal` object, is now represented in the key by what that method returns, which is also what `JSON.stringify` sends to the server.

In React, a date that every render creates anew, such as `{ now: new Date() }`, now makes a query run again after every render, and so without end, as `new Date().toISOString()` already did. Keep such a date in a state or a memo.
