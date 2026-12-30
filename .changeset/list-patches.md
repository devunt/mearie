---
'@mearie/core': patch
---

Fix lists that showed wrong items after they changed. A query receives only the added, removed and moved items of a list, and these were worked out from the previous list in the cache, even if the query showed another one. When a field such as `viewer` changed to another user, the query could show the items of both users. When a query had waited for missing fields of a new item, it could miss an item after its refetch. In these cases the query now receives the whole list. It also receives the whole list if the list is inside an item that moves in the same response, which was sent as single changes before.
