---
'@mearie/core': minor
'@mearie/react': patch
'@mearie/vue': patch
'@mearie/svelte': patch
'@mearie/solid': patch
---

Request active queries again after `client.extension('cache').clear()`. The method dropped the queries together with the data, so a component that stayed on screen kept the old data, for example that of the previous user after a logout, and got no update from the cache any more. Active queries now go back to loading without data, or to their `initialData`, and get their data from a new request. A `cache-only` query sends no request and its data becomes `null`. `network-only` queries and those with `skip` don't follow the cache and keep their data.
