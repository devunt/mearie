---
'@mearie/core': patch
---

Cancel a request of `httpExchange` that replaced another one. When a query is refetched while its previous request is still running, such as after two invalidations in a row, the previous request is aborted. As it ended, it also removed the abort controller of the new request, which could then no longer be aborted: it went on after the query was unmounted, and if another refetch followed, its older response could arrive last and overwrite the newer data.

An aborted request also no longer gives a result. When it was aborted while its response body was being read, the query showed an error like "This operation was aborted".
