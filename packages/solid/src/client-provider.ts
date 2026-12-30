import { createComponent, createContext, createUniqueId, useContext } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { Client, SchemaMeta } from '@mearie/core';

const ClientContext = createContext<Client | null>(null);

const clientIds = new WeakMap<Client, string>();

export type ClientProviderProps<TMeta extends SchemaMeta = SchemaMeta> = {
  client: Client<TMeta>;
  children: JSX.Element;
};

export const ClientProvider = <TMeta extends SchemaMeta = SchemaMeta>(
  props: ClientProviderProps<TMeta>,
): JSX.Element => {
  const client = props.client as Client;

  // Hydration ids follow the order of creation, so an id is taken even when the client already has one.
  const id = createUniqueId();
  if (client && !clientIds.has(client)) {
    clientIds.set(client, id);
  }

  return createComponent(ClientContext, {
    value: client,
    get children() {
      return props.children;
    },
  });
};

export const useClient = <TMeta extends SchemaMeta = SchemaMeta>(): Client<TMeta> => {
  const client = useContext(ClientContext);

  if (!client) {
    throw new Error('useClient must be used within ClientProvider');
  }

  return client as Client<TMeta>;
};

/**
 * Returns the id that tells the clients of a page apart. It is the same on the server and in the browser only if the
 * first provider the client is given to in the browser is created during hydration. Otherwise the client keeps an id
 * that the server does not know.
 * @internal
 * @param client - The client.
 * @returns The id from the first provider the client was given to, or `undefined` if there was none.
 */
export const getClientId = (client: Client): string | undefined => clientIds.get(client);
