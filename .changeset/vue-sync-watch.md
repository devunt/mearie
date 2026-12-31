---
'@mearie/vue': patch
---

Show the latest data when a `watch` with `flush: 'sync'` changes the cache. If an update had several parts, the watcher ran after the first one. When it changed the cache there, for example with an optimistic mutation, the rest of the older update was applied after the newer one, and the query or fragment that the watcher reads ended on old values or a wrong list. The newer update now waits until the older one is complete.
