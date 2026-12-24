---
'@mearie/core': minor
---

Accept a function as the `headers` of `httpExchange`. It is called each time a request is sent and may return a promise, so a header that changes while the client is in use, such as an access token, no longer needs a `fetch` of your own. This also fixes headers given in the other forms the option accepts: a `Headers` object was dropped, an array of pairs was sent with its indexes as names, and an `accept` or `content-type` written in lowercase was added to the default value instead of replacing it. A custom `fetch` now receives the headers as a `Headers` object.
