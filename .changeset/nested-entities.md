---
'@mearie/core': patch
---

Follow the entities inside an object without a key, such as the product of a cart line. After the object changed, a query kept following the entities that were inside before. Changes of a new entity did not arrive, and a change of one that had left could throw an error in Vue and Svelte.
