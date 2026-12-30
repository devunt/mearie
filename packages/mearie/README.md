# mearie

Build-time codegen and tooling for Mearie GraphQL client.

This package provides a Vite plugin, a CLI and code generation tools
that extract GraphQL queries from your source code and generate TypeScript types
at build time.

## Installation

```bash
npm install -D mearie
```

This package provides build-time code generation, a Vite plugin and a CLI for
automatic TypeScript type generation from GraphQL operations.
For runtime functionality, install a framework-specific package like
[@mearie/react](https://www.npmjs.com/package/@mearie/react),
[@mearie/vue](https://www.npmjs.com/package/@mearie/vue),
[@mearie/svelte](https://www.npmjs.com/package/@mearie/svelte), or
[@mearie/solid](https://www.npmjs.com/package/@mearie/solid).

## Usage

Add the Vite plugin to your `vite.config.ts`:

```typescript
import { defineConfig } from 'vite';
import mearie from 'mearie/vite';

export default defineConfig({
  plugins: [mearie()],
});
```

For Next.js and other tools, run the CLI before your build:

```bash
npx mearie generate
```

See the [setup guide](https://mearie.dev/getting-started/setup#next-js) for the
rest of the Next.js setup.

For framework-specific runtime usage, see [@mearie/react](https://www.npmjs.com/package/@mearie/react),
[@mearie/vue](https://www.npmjs.com/package/@mearie/vue),
[@mearie/svelte](https://www.npmjs.com/package/@mearie/svelte), or
[@mearie/solid](https://www.npmjs.com/package/@mearie/solid).

## Documentation

Full documentation is available at <https://mearie.dev/>.
