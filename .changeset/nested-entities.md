---
'@mearie/core': patch
---

Follow the entities inside an object without a key. Such an object is stored inside its parent, and a change to it only replaced its value in the data of a query. The query kept following the entities that were inside before, so changes of an entity that came into the object, also in a list, did not arrive, and a change of an entity that had left it could throw an error. The query now follows the new entities.

When the new value of such an object lacks fields that a query selects, the query now keeps its previous data until the fields arrive, as it does for an entity. It received the object without the fields before.

A query that waits for missing fields no longer receives changes of an entity that it does not show yet, which threw an error in Vue and Svelte.

Following the entities of a query again after a link changed no longer takes time that grows with the square of the size of the query.
