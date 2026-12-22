---
'@mearie/native': minor
'@mearie/shared': minor
---

Include the member types of every union in the generated `schema`, as `schema.unions[name].members`. A client is generated against one version of the schema, so when the server later adds a member to a union, a response can carry a `__typename` the client has never seen. Code that handles unions generically, such as an exchange or a wrapper around the client, can now tell such a member from the ones it was built with. `unions` is omitted when the schema defines no union.
