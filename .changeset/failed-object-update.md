---
'@mearie/core': patch
---

Restore an object without a key when an optimistic update to it is rolled back. The update modified the same object that was kept for the rollback, so after the mutation failed the optimistic values stayed.
