---
'@mearie/core': patch
---

Do not send a query or mutation whose `signal` is already aborted when it starts. This affected operations that start through a hook or `executeQuery` and `executeMutation`: the operation completed at once without a result, but its request was still sent, so an aborted mutation changed data on the server. Nothing could cancel the request afterwards, and an aborted query kept its subscription to the cache.
