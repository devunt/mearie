---
'@mearie/core': patch
---

Restore the previous data when an optimistic update is rolled back. After a rollback, the cache now holds what it would hold if the update had never been made. This was not the case for:

- An object without a key, which is stored inside its parent. The update modified the same object that was kept for the rollback, so the optimistic values stayed after the mutation failed.
- A field that another result wrote while the mutation was running. The rollback restored the value from before the update, and the newer value from the server was lost.
- A field that several optimistic updates wrote. If they wrote different parts of an object without a key, or the same value, the rollback of one also removed or kept values of the other.
- A cache that was cleared while the mutation was running. The rollback wrote the values from before into the empty cache.
