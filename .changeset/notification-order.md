---
'@mearie/core': patch
---

Show the latest data in the other queries when a callback of one query changes the cache while queries are being updated. If an effect of one query started an optimistic mutation as soon as its data changed, for example to mark messages as read, another query on the same data received the change of the mutation first and the older one after it. It then kept showing the old data, and a list could show an item twice. This happened in Solid with `createEffect`, in Vue with `watch` and `flush: 'sync'`, and in callbacks that listen to the client directly. The cache now sends the older change first. A query that a callback makes incomplete while its first result is written also gets all its data once it is complete, and not only a part of it.

Two cases can still end on old data. If the same query is used twice and `dedupExchange` joins them, the second one can. In Vue, the query that a `watch` with `flush: 'sync'` belongs to can, if the callback changes another field that the same update also changes. The default `flush` does not have this problem.
