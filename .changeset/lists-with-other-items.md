---
'@mearie/core': patch
---

Show every change to a list with items that are not entities. The cache compared such a list only by the keys of its entities. If a list held an entity and an object without a key, a change to the object did not arrive, and items could end up in the wrong place. The same happened to an entity that replaced another in a list of lists, and to a list from which `null` was removed. A list in which the same entity occurs more than once could show its items in the wrong order, or one too many. These lists are now replaced as a whole. A list of different entities still receives just the added, removed and moved items.
