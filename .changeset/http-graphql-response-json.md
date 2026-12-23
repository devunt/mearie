---
'@mearie/core': patch
---

Read the GraphQL errors of a response with an error status. The HTTP exchange dropped the body of every such response, so a request the server rejected, such as one with an invalid variable, only gave `HTTP 400`. It now sends `Accept: application/graphql-response+json, application/json;q=0.9` and reads the body whatever the status is when the server answers with `application/graphql-response+json`.
