import { afterEach, describe, expect, it } from 'vitest';
import type { Artifact, Client } from '@mearie/core';
import { drainTransfer, fillMissing, readTransfer, takeUnsent } from './cache-transfer.ts';
import { getClientId, useClient } from './client-provider.ts';
import { createTestClient, renderPrimitive } from './test-utils.tsx';

describe('takeUnsent', () => {
  it('sends each field once', () => {
    const sent = new Map<string, string>();

    expect(takeUnsent({ 'User:1': { 'name@{}': 'A' } }, sent)).toEqual({ 'User:1': { 'name@{}': 'A' } });
    expect(takeUnsent({ 'User:1': { 'name@{}': 'A', 'likes@{}': 1 } }, sent)).toEqual({ 'User:1': { 'likes@{}': 1 } });
    expect(takeUnsent({ 'User:1': { 'name@{}': 'A', 'likes@{}': 1 } }, sent)).toEqual({});
  });

  it('sends a field again when its value changed', () => {
    const sent = new Map<string, string>();
    takeUnsent({ 'User:1': { 'name@{}': 'A', 'likes@{}': 1 } }, sent);

    expect(takeUnsent({ 'User:1': { 'name@{}': 'A', 'likes@{}': 2 } }, sent)).toEqual({ 'User:1': { 'likes@{}': 2 } });
  });

  it('tells a null from a field without a value', () => {
    expect(takeUnsent({ 'User:1': { 'name@{}': null, 'likes@{}': undefined } }, new Map())).toStrictEqual({
      'User:1': { 'name@{}': null },
    });
  });
});

describe('fillMissing', () => {
  it('keeps browser values and fills only what is missing', () => {
    expect(
      fillMissing(
        { 'User:1': { 'likes@{}': 5 } },
        { 'User:1': { 'likes@{}': 1, 'name@{}': 'A' }, 'User:2': { 'name@{}': 'B' } },
      ),
    ).toEqual({ 'User:1': { 'likes@{}': 5, 'name@{}': 'A' }, 'User:2': { 'name@{}': 'B' } });
  });

  it('keeps a null the browser already holds', () => {
    expect(
      fillMissing(
        { 'User:1': { 'name@{}': null, 'likes@{}': undefined } },
        { 'User:1': { 'name@{}': 'A', 'likes@{}': 1 } },
      ),
    ).toEqual({ 'User:1': { 'name@{}': null, 'likes@{}': 1 } });
  });

  it('merges embedded objects by field', () => {
    expect(
      fillMissing(
        { 'User:1': { 'address@{}': { 'city@{}': 'X' } } },
        { 'User:1': { 'address@{}': { 'city@{}': 'Y', 'zip@{}': '1' } } },
      ),
    ).toEqual({ 'User:1': { 'address@{}': { 'city@{}': 'X', 'zip@{}': '1' } } });
  });

  it('merges embedded lists of the same length by element, otherwise keeps the browser list', () => {
    const server = { 'User:1': { 'phones@{}': [{ 'no@{}': '1', 'kind@{}': 'home' }, null] } };

    expect(fillMissing({ 'User:1': { 'phones@{}': [{ 'no@{}': '9' }, { 'no@{}': '8' }] } }, server)).toEqual({
      'User:1': { 'phones@{}': [{ 'no@{}': '9', 'kind@{}': 'home' }, { 'no@{}': '8' }] },
    });
    expect(fillMissing({ 'User:1': { 'phones@{}': [{ 'no@{}': '9' }] } }, server)).toEqual({
      'User:1': { 'phones@{}': [{ 'no@{}': '9' }] },
    });
  });

  it('keeps a browser entity link over a server one', () => {
    expect(
      fillMissing(
        { 'Post:1': { 'author@{}': { __ref: 'User:1' }, 'editor@{}': { __ref: 'User:1' }, 'tags@{}': ['a'] } },
        { 'Post:1': { 'author@{}': { __ref: 'User:2' }, 'editor@{}': { 'name@{}': 'A' }, 'tags@{}': ['b'] } },
      ),
    ).toEqual({ 'Post:1': { 'author@{}': { __ref: 'User:1' }, 'editor@{}': { __ref: 'User:1' }, 'tags@{}': ['a'] } });
  });

  it('keeps a browser embedded object over a server entity link', () => {
    expect(
      fillMissing(
        { 'Post:1': { 'author@{}': { 'name@{}': 'A' } } },
        { 'Post:1': { 'author@{}': { __ref: 'User:2' } } },
      ),
    ).toEqual({ 'Post:1': { 'author@{}': { 'name@{}': 'A' } } });
  });

  it('does not change its inputs', () => {
    const browser = { 'User:1': { 'address@{}': { 'city@{}': 'X' } } };
    const server = { 'User:1': { 'address@{}': { 'zip@{}': '1' } } };
    fillMissing(browser, server);

    expect(browser).toEqual({ 'User:1': { 'address@{}': { 'city@{}': 'X' } } });
    expect(server).toEqual({ 'User:1': { 'address@{}': { 'zip@{}': '1' } } });
  });
});

describe('drainTransfer', () => {
  const GetTheme: Artifact<'query', 'GetTheme', { settings: { theme: string } }, Record<string, never>> = {
    kind: 'query',
    name: 'GetTheme',
    body: 'query GetTheme { settings { theme } }',
    selections: [
      {
        kind: 'Field',
        name: 'settings',
        type: 'Settings',
        selections: [{ kind: 'Field', name: 'theme', type: 'String' }],
      },
    ],
  };

  const createReceiver = (): { client: Client; receive: (index: number, value: unknown) => void } => {
    const { client } = createTestClient({
      resolve: (operation) => ({ operation, data: { settings: { theme: 'light' } } }),
    });
    renderPrimitive(useClient, client).dispose();

    const registry: Record<string, unknown> = {};
    Object.assign(globalThis, { _$HY: { r: registry } });

    return {
      client,
      receive: (index, value) => {
        registry[`mearie:${getClientId(client)}:${index}`] = value;
      },
    };
  };

  afterEach(() => {
    delete (globalThis as { _$HY?: unknown })._$HY;
  });

  it('keeps what the server sent apart from what the browser changes', async () => {
    const { client, receive } = createReceiver();
    receive(0, { __root: { 'settings@{}': { 'theme@{}': 'dark' } } });
    drainTransfer(client);
    expect(await client.query(GetTheme, {})).toEqual({ settings: { theme: 'dark' } });

    await client.query(GetTheme, {}, { fetchPolicy: 'network-only' });

    expect(await client.query(GetTheme, {})).toEqual({ settings: { theme: 'light' } });
    expect(readTransfer(client, GetTheme, {})?.data).toEqual({ settings: { theme: 'dark' } });
  });

  it('goes on with the next piece when one was cut off', () => {
    const { client, receive } = createReceiver();
    receive(0, Promise.reject(new Error('Truncated')));
    receive(1, { __root: { 'settings@{}': { 'theme@{}': 'dark' } } });
    drainTransfer(client);

    expect(readTransfer(client, GetTheme, {})?.data).toEqual({ settings: { theme: 'dark' } });
  });

  it('has nothing to read when the server sent nothing', () => {
    const { client } = createReceiver();
    drainTransfer(client);

    expect(readTransfer(client, GetTheme, {})).toBeUndefined();
  });
});
