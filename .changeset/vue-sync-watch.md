---
'@mearie/vue': patch
---

Show the latest data when a `watch` with `flush: 'sync'` changes the cache. Such a watcher can run after the first part of an update that has several parts. When it changed the cache there, for example with an optimistic mutation, the rest of the older update was applied after the newer one, and the query or fragment ended on old values or a wrong list. The rest of the older update is now applied before the newer one. A sync watcher that calls `refetch` when `loading` changes or a result arrives no longer leaves the older subscription open, which applied each update twice.
