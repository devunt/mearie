import { Title } from '@solidjs/meta';
import { Loading } from 'solid-js';
import { ClientProvider } from '@mearie/solid';
import { createMearieClient } from './lib/client.ts';
import { Router } from './router.ts';
import './app.css';

export default function App() {
  // The server renders `App` once per request, so every request gets a client, and a cache, of its own.
  const client = createMearieClient();

  return (
    <Router>
      {(props) => (
        <>
          <Title>Mearie Solid Examples</Title>
          <ClientProvider client={client}>
            <div class="min-h-screen flex flex-col">
              <header class="border-b border-neutral-200">
                <div class="max-w-7xl mx-auto px-6">
                  <div class="flex items-center h-16">
                    <a href="/" class="text-lg font-semibold text-neutral-950">
                      Mearie Examples
                    </a>
                  </div>
                </div>
              </header>
              <main class="flex-1">
                <div class="max-w-7xl mx-auto px-6 py-12 pb-24">
                  <Loading>{props.children}</Loading>
                </div>
              </main>
            </div>
          </ClientProvider>
        </>
      )}
    </Router>
  );
}
