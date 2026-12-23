# @mearie/config

## 0.1.3

### Patch Changes

- 38461f1: Look for the Mearie config file in Vite's `root` first. The Vite plugin only looked in the folder Vite was run from, so running Vite for an app from another folder, as a monorepo or a test runner does, ignored the app's `mearie.config.ts` and wrote `.mearie` to the wrong folder. When `root` has no config file, the plugin looks in the current folder as before.

## 0.1.2

### Patch Changes

- 1b248b5: Add snapshot release support

## 0.1.1

### Patch Changes

- f391689: fix: correct publishConfig exports to match tsdown output extensions

  `tsdown` outputs `.mjs`/`.cjs` files with `.d.mts`/`.d.cts` type declarations,
  but `publishConfig.exports` was referencing `.js`/`.d.ts` files that do not exist.
  TypeScript with `moduleResolution: bundler` follows the `exports` field directly,
  so it failed to resolve types for all published packages.

  Updated all `publishConfig.exports` to use nested `import`/`require` conditions
  with the correct `.mjs`/`.d.mts` and `.cjs`/`.d.cts` extensions respectively.

## 0.1.0

### Minor Changes

- cf2f4e0: Version packages
