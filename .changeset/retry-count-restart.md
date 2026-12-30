---
'@mearie/core': patch
---

Retry the refetch of a query that was retried before. `cacheExchange` refetches an invalidated query by sending its operation again. When the query had needed retries, that operation still carried the attempt count of `retryExchange`, so the refetch started from the old count. A query that had loaded at its last attempt, or had failed at it, showed the first error of every later refetch instead of retrying it. Such a refetch now has all its attempts and starts with the shortest delay, so its error shows up only after the last attempt.

With a custom `shouldRetry` that accepts the errors of subscriptions, the count of a subscription now starts again after each event. It was never reset, so a subscription that ran for a long time stopped being retried after a few errors, however far apart they were. `maxAttempts` now limits the attempts in a row without an event.
