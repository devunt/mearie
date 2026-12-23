---
'@mearie/vite': patch
---

Update a changed document together with the code generated for it. The Vite plugin generated the code 100 ms after a change, so the browser ran the changed file with the old generated code, which does not have the new document, and the update failed with an error such as `Cannot read properties of undefined`. The plugin now waits for the generation and sends both in one update. It also leaves the generated module alone when its code did not change.
