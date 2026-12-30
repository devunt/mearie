---
'@mearie/core': patch
---

Show the latest data in every query when a callback changes the cache while queries are being updated. If an effect of one query started an optimistic mutation as soon as its data changed, for example to mark messages as read, another query on the same data received the change of the mutation first and the older one after it. It then kept showing the old data, and a list could show an item twice. This happened in Solid with `createEffect`, in Vue with `watch` and `flush: 'sync'`, and in callbacks that listen to the client directly. The cache now sends the older change first. If the same query is used twice and `dedupExchange` joins them, the second one can still end on the old data.
