---
'@mearie/core': patch
---

Restore the right data when an optimistic update is rolled back. The rollback now takes only the values of that update out of the cache, and keeps the results and the other optimistic updates that were written after it. Before, it went wrong in these cases:

- An object without a key, which is stored inside its parent. The update modified the same object that was kept for the rollback, so the optimistic values stayed after the mutation failed.
- A field that another result wrote while the mutation was running. The rollback restored the value from before the update, and the newer value from the server was lost.
- Two mutations that change the same field. If one sets the color of a theme and the other its size, the failure of the first also undid the size. If both set a name to the same value and the first failed, the name of the second was lost.
- A cache filled by `hydrate`. The query received an object without a key in the internal form of the cache, with keys like `color@{}`.
- A cache that was cleared while the mutation was running. The rollback wrote the values from before into the empty cache.
