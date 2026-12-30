---
'@mearie/core': patch
---

Apply a cache update once to a query that was retried. `retryExchange` sent the operation again without ending the failed attempt, so `cacheExchange` kept one subscription to the cache for each attempt and sent every later update that many times. A list that got a new item showed it twice after one retry. With a custom `shouldRetry`, a retried subscription received its events twice for the same reason. `retryExchange` now sends a teardown for the failed attempt right before the retry. Until then the query keeps its data and its updates. A custom exchange placed after `retryExchange` sees this teardown too. A retried subscription is closed and opened again, even if its client has reconnected by itself in the meantime.

Retry a query whose source is subscribed to again after it was unsubscribed. `retryExchange` remembered every operation that was torn down and never forgot it, so when such a query failed, it was not retried and the error was not reported either: the query waited forever.
