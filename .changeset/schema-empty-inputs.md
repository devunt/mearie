---
'@mearie/native': patch
---

Generate `inputs` in `schema` even when the GraphQL schema has no input type. It was left out in that case, although the type of the schema says it is always there. A client with custom scalars reads it for each variable, so every operation with variables failed with `Cannot read properties of undefined`.
