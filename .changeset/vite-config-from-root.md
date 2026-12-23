---
'@mearie/config': patch
'@mearie/vite': patch
---

Look for the Mearie config file in Vite's `root` first. The Vite plugin only looked in the folder Vite was run from, so running Vite for an app from another folder, as a monorepo or a test runner does, ignored the app's `mearie.config.ts` and wrote `.mearie` to the wrong folder. When `root` has no config file, the plugin looks in the current folder as before.
