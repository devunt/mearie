---
'@mearie/core': patch
---

Remove the `optimisticResponse` of a mutation that is cancelled. `cacheExchange` removed it only when the mutation got a result, and a mutation that is aborted through its `signal`, or whose source is unsubscribed, never gets one. The optimistic data then stayed in the cache as if the server had confirmed it. The queries that show it now go back to the data from before, or to the optimistic data of another mutation that is still running.

The server may have run a cancelled mutation anyway. Refetch or invalidate the data if that matters.
