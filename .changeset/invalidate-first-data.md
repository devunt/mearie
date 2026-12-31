---
'@mearie/core': patch
---

Let a query follow the cache when `invalidate` gave it its first data. If another query had loaded the same data before the request of the query finished, an invalidation showed it as stale. The cache did not note that the query had data then, so it ignored every change until its own result, and for good if its request failed.
