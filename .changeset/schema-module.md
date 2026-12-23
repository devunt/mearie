---
'@mearie/native': minor
'@mearie/codegen': minor
'@mearie/vite': minor
---

Add `$mearie/schema`, a module with only the generated `schema`. `$mearie` holds the schema together with the code of every document, so editing a document also updated the module that creates the client. That module usually starts the app and cannot be replaced on its own, so the Vite dev server reloaded the page. Import `schema` from `$mearie/schema` to keep the page; `$mearie` still exports it.
