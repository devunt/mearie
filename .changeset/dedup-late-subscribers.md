---
'@mearie/core': patch
---

Keep every query updated when `dedupExchange` is used and identical queries start at different times. `dedupExchange` tracked who waits for a result by query and variables, so a query that started after the first result had arrived replaced the ones before it. With `cacheExchange`, the earlier query then stopped receiving cache updates and the later one received each update twice, which could add the same list item two times. GraphQL subscriptions had the same problem. Results now go to the operations that joined the request they belong to.

This also fixes related cases: closing the first of several identical queries before it was sent no longer leaves the others waiting forever, closing the last one now cancels the request that was sent, and an operation with `dedup.skip` receives only its own result and is not joined by others.

The queries and subscriptions that `dedupExchange` forwards now have a key of their own, so exchanges after it see a different `operation.key` than the ones before it.
