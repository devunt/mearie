import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client, Exchange, FetchPolicy, OperationResult } from '@mearie/core';
import {
  AggregatedError,
  cacheExchange,
  dedupExchange,
  isAggregatedError,
  isExchangeError,
  isGraphQLError,
} from '@mearie/core';
import { fromValue, makeSubject, merge, pipe, tap } from '@mearie/core/stream';
import { getClientId } from './client-provider.ts';
import {
  answerPrice,
  answerUser,
  balances,
  caught,
  controls,
  type FixtureName,
  priceFallbacks,
} from './ssr-fixtures.tsx';
import { openPage, renderOnServer } from './ssr-harness.ts';
import { GetPrice, GetUser, GetUserCard, LikeUser, Money } from './test-schema.ts';
import { createTestClient, makeResult, tick } from './test-utils.tsx';

type Options = Parameters<typeof createTestClient>[0];

const GET_X = 'GetUser:{"id":"x"}';

const withoutCache = (http: Exchange): Exchange[] => [http];

const createBrowserClient = (options?: Partial<Options>) => createTestClient({ resolve: answerUser, ...options });

let cleanups: (() => void)[] = [];

/** Runs a step in which Solid has to report something, once per given pattern. Anything else fails the test. */
const expectReports = async <T,>(patterns: RegExp[], step: () => Promise<T>): Promise<T> => {
  const reports: unknown[] = [];
  const record = (message: unknown) => void reports.push(message);
  const spies = [
    vi.spyOn(console, 'warn').mockImplementation(record),
    vi.spyOn(console, 'error').mockImplementation(record),
  ];

  try {
    const value = await step();
    expect(reports).toEqual(patterns.map((pattern) => expect.stringMatching(pattern) as unknown));
    return value;
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
};

const open = async (fixture: FixtureName) => {
  const isFailing = fixture === 'exchange error' || fixture.startsWith('error');
  const patterns = isFailing ? [/^\[SSR_RENDER_ERROR_CONTAINED\]/] : [];
  // The ref has loaded right before the error, so Solid still has to send it.
  if (fixture.endsWith('loading ref')) patterns.push(/^\[SSR_SUBTREE_ABANDONED\]/);
  const render = await expectReports(patterns, () => renderOnServer(fixture));
  const page = openPage(render);

  return {
    render,
    ...page,
    hydrate: (...clients: Parameters<typeof page.hydrate>) => {
      const hydrated = page.hydrate(...clients);
      cleanups.push(hydrated.dispose);
      return hydrated.root;
    },
  };
};

/** Opens a page whose stream has ended, and hydrates it. */
const openFinished = async (fixture: FixtureName, options?: Partial<Options>) => {
  const page = await open(fixture);
  await page.feedAll();
  const serverText = document.body.textContent;

  const { client, requests } = createBrowserClient(options);
  const root = page.hydrate(client);
  await tick();
  await tick();

  return { ...page, serverText, client, requests, root };
};

beforeEach(() => {
  caught.error = undefined;
  balances.length = 0;
});

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

describe('cache transfer', () => {
  it('hydrates a finished stream without requests', async () => {
    const page = await open('streaming');
    await page.feedAll();
    const serverText = document.body.textContent;
    const serverNodes = [...document.querySelectorAll('p')];
    expect(serverText).toContain('Name of x likes: 7');
    expect(serverNodes).toHaveLength(3);

    const { client, requests } = createBrowserClient();
    const root = page.hydrate(client);
    await tick();
    await tick();

    expect(root.textContent).toBe(serverText);
    expect([...root.querySelectorAll('p')]).toEqual(serverNodes);
    expect(requests).toEqual([]);
    expect(page.render.requests).toEqual([GET_X, 'GetUser:{"id":"y"}', 'GetUserLikes:{"id":"z"}']);
  });

  it('hydrates while chunks are still arriving', async () => {
    const page = await open('streaming');
    const { client, requests } = createBrowserClient();
    const root = page.hydrate(client);
    await tick();
    expect(root.textContent).toBe('Users[a][b]');

    await page.feedNext();
    expect(root.textContent).toContain('Name of x likes: 7');
    expect(root.textContent).toContain('[b]');

    await page.feedAll();
    await tick();
    expect(root.textContent).not.toContain('[b]');
    expect(root.textContent).toContain('Name of y likes: 7');
    expect(root.textContent).toContain('z likes: 7');
    expect(requests).toEqual([]);
  });

  it('reads an entity delivered with a boundary that has not hydrated yet', async () => {
    const page = await open('shared');
    const { client, requests } = createBrowserClient();
    const root = page.hydrate(client);
    await tick();

    while (!root.textContent.includes('x likes: 7') && (await page.feedNext()));
    expect(root.textContent).toBe('[a]x likes: 7');

    await page.feedAll();
    await tick();
    expect([...root.querySelectorAll('p')].map((node) => node.textContent)).toEqual([
      'Name of x',
      'Name of slow',
      'x likes: 7',
    ]);
    expect(requests).toEqual([]);
  });

  it('hydrates a query whose variables come from another query', async () => {
    const page = await open('waterfall');
    const { client, requests } = createBrowserClient();
    const root = page.hydrate(client);
    await page.feedAll();
    await tick();

    expect(root.textContent).toBe('Name of x, x-next likes: 7');
    expect(requests).toEqual([]);
  });

  it('hydrates a query outside of <Loading>', async () => {
    const { render, requests, root } = await openFinished('blocking');

    expect(render.chunks[0]).toContain('Name of x</p>');
    expect(root.textContent).toBe('Name of x');
    expect(requests).toEqual([]);
  });

  it('sends a shared entity once', async () => {
    const { chunks } = await renderOnServer('shared');

    expect(chunks.join('').match(/"name@\{\}":"Name of x"/g)).toHaveLength(1);
    expect(chunks.join('').match(/"name@\{\}":"Name of slow"/g)).toHaveLength(1);
  });

  it('does not request again when two components use the same query', async () => {
    const { requests, root } = await openFinished('duplicate');

    expect(root.textContent).toBe('Name of xName of xName of x');
    expect(requests).toEqual([]);
  });

  it('restores class scalars', async () => {
    const page = await open('streaming');
    await page.feedAll();
    const { client } = createBrowserClient();
    page.hydrate(client);

    // Hydration keeps the text of the server whatever it reads, so only the values tell. All of them count: the query
    // reads the cache of the browser right after hydration, which would replace a scalar that was not restored.
    expect(balances.length).toBeGreaterThanOrEqual(2);
    expect(balances.map((balance) => balance instanceof Money && balance.format())).toEqual(balances.map(() => '100'));
    expect(page.render.errors).toEqual([]);
  });

  it('hydrates with an exchange in front of the cache that answers later', async () => {
    const page = await open('dedup');
    const { client, requests } = createBrowserClient({
      resolve: (operation) => answerUser(operation, { likes: 8 }),
      exchanges: (http) => [dedupExchange(), cacheExchange(), http],
    });
    const root = page.hydrate(client);
    await page.feedAll();
    await tick();
    await tick();

    expect(root.textContent).toContain('Name of x likes: 7 balance: Money 100');
    expect(root.textContent).toContain('z likes: 7');
    expect(requests).toEqual([]);

    await client.mutation(LikeUser, { id: 'z' });
    await tick();
    expect(root.textContent).toContain('z likes: 8');
  });

  it('keeps two clients on one page apart', async () => {
    const page = await open('two clients');
    await page.feedAll();
    const first = createBrowserClient();
    const second = createBrowserClient();
    const root = page.hydrate(first.client, second.client);
    await tick();
    await tick();

    expect(root.textContent).toBe('Name from 0Name from 1');
    expect([...first.requests, ...second.requests]).toEqual([]);
  });

  it('knows a client by the same id on both sides when a nested provider is given the same one', async () => {
    const { client, render, requests, root } = await openFinished('nested provider');

    const serverIds = [...render.chunks.join('').matchAll(/"mearie:(.+?):\d+"/g)].map(([, id]) => id);
    expect(serverIds).toEqual([getClientId(client), getClientId(client)]);
    expect(root.textContent).toBe('Name of xy likes: 7');
    expect(requests).toEqual([]);
  });

  it('requests what the server rendered but did not send', async () => {
    const page = await open('cache-first');
    await page.feedAll();
    const registry = (globalThis as unknown as { _$HY: { r: Record<string, unknown> } })._$HY.r;
    const piece = Object.keys(registry).filter((key) => key.startsWith('mearie:'));
    expect(piece).toHaveLength(1);
    delete registry[piece[0]!];

    const { client, requests } = createBrowserClient();
    const root = await expectReports([/^Hydration key miss/], async () => {
      const hydrated = page.hydrate(client);
      await tick();
      await tick();
      return hydrated;
    });

    expect(root.textContent).toBe('Name of x');
    expect(requests).toEqual([GET_X]);
  });
});

describe('after hydration', () => {
  it('subscribes to each query once, and only when its part of the page is hydrated', async () => {
    const active = new Set<string>();
    let executed = 0;
    const trackOperations: Exchange = ({ forward }) => ({
      name: 'track',
      io: (ops$) =>
        pipe(
          ops$,
          tap((operation) => {
            if (operation.variant === 'teardown') {
              active.delete(operation.key);
            } else {
              active.add(operation.key);
              executed += 1;
            }
          }),
          forward,
        ),
    });

    const page = await open('streaming');
    const { client } = createBrowserClient({ exchanges: (http) => [trackOperations, cacheExchange(), http] });
    page.hydrate(client);
    await tick();
    expect(executed).toBe(0);

    await page.feedAll();
    await tick();
    await tick();
    expect(executed).toBe(3);
    expect(active.size).toBe(3);

    for (const cleanup of cleanups.splice(0)) cleanup();
    await tick();
    expect(active.size).toBe(0);
  });

  it('keeps updating from the cache after hydration', async () => {
    const { client, requests, root } = await openFinished('streaming', {
      resolve: (operation) => answerUser(operation, { likes: 8 }),
    });
    expect(root.textContent).toContain('Name of x likes: 7');

    await client.mutation(LikeUser, { id: 'x' });
    await tick();

    expect(root.textContent).toContain('Name of x likes: 8');
    expect(root.textContent).toContain('Name of y likes: 7');
    expect(requests).toEqual(['LikeUser:{"id":"x"}']);
  });

  it('keeps a newer browser value when a late chunk arrives', async () => {
    const page = await open('late');
    let likes = 8;
    const { client, requests } = createBrowserClient({ resolve: (operation) => answerUser(operation, { likes }) });
    const root = page.hydrate(client);
    while (!root.textContent.includes('likes: 6') && (await page.feedNext()));
    expect(root.textContent).toBe('Name of 1 likes: 6 balance: Money 100[b]');
    expect(page.render.chunks.at(-1)).toContain('"likes@{}":7');

    await client.mutation(LikeUser, { id: '1' });
    await tick();
    expect(root.textContent).toBe('Name of 1 likes: 8 balance: Money 100[b]');

    await page.feedAll();
    await tick();
    expect(root.textContent).toBe('Name of 1 likes: 8 balance: Money 1001 likes: 8');
    expect(requests).toEqual(['LikeUser:{"id":"1"}']);

    likes = 9;
    await controls.refetch();
    await tick();
    expect(root.textContent).toBe('Name of 1 likes: 9 balance: Money 1001 likes: 9');
    expect(requests).toEqual(['LikeUser:{"id":"1"}', 'GetUser:{"id":"1"}']);
  });

  it('hydrates a fragment with class scalars without requests, then keeps updating', async () => {
    const { render, serverText, client, requests, root } = await openFinished('fragment', {
      resolve: (operation) => answerUser(operation, { likes: 8 }),
    });

    expect(serverText).toBe('Name of x likes: 7 balance: 100');
    expect(root.textContent).toBe(serverText);
    expect(balances.length).toBeGreaterThanOrEqual(1);
    expect(balances.map((balance) => balance instanceof Money && balance.format())).toEqual(balances.map(() => '100'));

    // The name is in the markup and in the cache, and nowhere else.
    const page = render.chunks.join('');
    expect(page.match(/"name@\{\}":"Name of x"/g)).toHaveLength(1);
    expect(page.match(/Name of x/g)).toHaveLength(2);
    expect(render.errors).toEqual([]);
    expect(render.activeOperations).toBe(0);
    expect(requests).toEqual([]);

    await client.mutation(LikeUser, { id: 'x' });
    await tick();
    expect(root.textContent).toBe('Name of x likes: 8 balance: 100');
    expect(requests).toEqual(['LikeUser:{"id":"x"}']);
  });

  it('keeps a newer browser value when a fragment arrives in a late chunk', async () => {
    let likes = 8;
    const page = await open('late fragment');
    const { client, requests } = createBrowserClient({ resolve: (operation) => answerUser(operation, { likes }) });
    const root = page.hydrate(client);
    while (!root.textContent.includes('likes: 6') && (await page.feedNext()));
    expect(root.textContent).toBe('Name of 1 likes: 6 balance: Money 100[b][c]');
    expect(page.render.chunks.join('')).toContain('Name of 1 likes: 7 balance: 100');

    await client.mutation(LikeUser, { id: '1' });
    await tick();
    expect(root.textContent).toBe('Name of 1 likes: 8 balance: Money 100[b][c]');

    while (root.textContent.includes('[b]') && (await page.feedNext()));
    await tick();
    const texts = () => [...root.querySelectorAll('p')].map((node) => node.textContent);
    expect(texts()).toEqual(['Name of 1 likes: 8 balance: Money 100', 'Name of 1 likes: 8 balance: 100']);
    expect(root.textContent).toContain('[c]');

    likes = 9;
    await client.mutation(LikeUser, { id: '1' });
    await tick();
    expect(texts()).toEqual(['Name of 1 likes: 9 balance: Money 100', 'Name of 1 likes: 9 balance: 100']);

    await page.feedAll();
    await tick();
    expect(texts()).toEqual([
      'Name of 1 likes: 9 balance: Money 100',
      'Name of 1 likes: 9 balance: 100',
      'slow likes: 7',
    ]);
    expect(requests).toEqual(['LikeUser:{"id":"1"}', 'LikeUser:{"id":"1"}']);
  });

  it.each([
    ['a user that the server sent as well', 'late card', 'y'],
    ['a user that only the browser has', 'late card', 'z'],
    ['a list that the server sent as well', 'late cards', 'y'],
    ['a list that only the browser has', 'late cards', 'z'],
  ] as const)('follows a ref that changed before the fragment was hydrated: %s', async (_name, fixture, id) => {
    const page = await open(fixture);
    const { client } = createBrowserClient({
      resolve: (operation) => answerUser(operation, operation.artifact.name === 'LikeUser' ? { likes: 8 } : {}),
    });
    const root = page.hydrate(client);
    while (root.textContent.includes('[c]') && (await page.feedNext()));
    expect(root.querySelector('h2')!.textContent).toBe('x');
    expect(root.textContent).toContain('[b]');

    controls.setId(id);
    await tick();
    await tick();
    expect(root.querySelector('h2')!.textContent).toBe(id);
    expect(root.textContent).toContain('[b]');

    // Solid renders the card anew, as its markup is of no use.
    await expectReports([/^Hydration key miss/], async () => {
      await page.feedAll();
      await tick();
    });
    const card = () => root.querySelector('h2 ~ p')!.textContent;
    const next = fixture === 'late cards' ? `, Name of ${id}-next likes: 7` : ' balance: 100';
    expect(card()).toBe(`Name of ${id} likes: 7${next}`);
    expect(root.textContent).toContain('slow likes: 7');

    await client.mutation(LikeUser, { id });
    await tick();
    expect(card()).toBe(`Name of ${id} likes: 8${next}`);
  });

  it.each([
    ['from none to a user', 'late empty card', 'y', 'Name of y likes: 7 balance: 100'],
    ['from a user to none', 'late card', 'none', 'undefined likes: undefined balance: undefined'],
  ] as const)('follows a ref that changed %s before the fragment was hydrated', async (_name, fixture, id, text) => {
    const page = await open(fixture);
    const { client } = createBrowserClient({
      resolve: (operation) => (id === 'none' ? { operation, data: { user: null } } : answerUser(operation)),
    });
    const root = page.hydrate(client);
    while (!root.querySelector('h2') && (await page.feedNext()));

    controls.setId(id);
    await tick();
    await tick();
    expect(root.querySelector('h2')!.textContent).toBe(id === 'none' ? '' : id);
    expect(root.textContent).toContain('[b]');

    await expectReports([/^Hydration key miss/], async () => {
      await page.feedAll();
      await tick();
    });
    expect(root.querySelector('h2 ~ p')!.textContent).toBe(text);
  });

  it.each([
    ['new variables', 'late card'],
    ['new variables', 'late cards'],
    ['a clear', 'late card'],
    ['a clear', 'late cards'],
  ] as const)('waits for data that is loading while the fragment is hydrated: %s, %s', async (change, fixture) => {
    const page = await open(fixture);
    const answers: (() => void)[] = [];
    const { client } = createBrowserClient({
      resolve: (operation) =>
        new Promise((resolve) => {
          answers.push(() => resolve(answerUser(operation, { likes: 9 })));
        }),
    });
    const root = page.hydrate(client);
    while (root.textContent.includes('[c]') && (await page.feedNext()));
    expect(root.textContent).toContain('[b]');

    if (change === 'a clear') client.extension('cache').clear();
    else controls.setId('z');
    await tick();
    // Solid renders the card anew, as its markup is of no use.
    await expectReports([/^Hydration key miss/], async () => {
      await page.feedAll();
      await tick();
      expect(root.querySelector('h2 ~ p')!.textContent).toContain('Name of x likes: 7');

      for (const answer of answers.splice(0)) answer();
      await tick();
      await tick();
    });

    const id = change === 'a clear' ? 'x' : 'z';
    expect(root.querySelector('h2')!.textContent).toBe(id);
    expect(root.querySelector('h2 ~ p')!.textContent).toContain(`Name of ${id} likes: 9`);
  });

  it('shows what the browser holds in a fragment that was created before its data arrived', async () => {
    const page = await open('outer fragment');
    const { client, requests } = createBrowserClient({ resolve: (operation) => answerUser(operation, { likes: 8 }) });
    await client.query(GetUserCard, { id: 'x' });
    const root = page.hydrate(client);
    await tick();
    expect(root.textContent).toBe('[a]');

    await page.feedAll();
    await tick();
    expect(root.textContent).toBe('Name of x likes: 8');
    expect(requests).toEqual(['GetUserCard:{"id":"x"}']);
  });

  it('sends nothing for a fragment that is not hydrated', async () => {
    const { chunks, errors } = await renderOnServer('static fragment');

    expect(chunks.join('')).toContain('Name of x likes: 7 balance: 100');
    expect(chunks.join('')).not.toContain('mearie:');
    expect(errors).toEqual([]);
  });

  it('hydrates a fragment without cacheExchange in place, and sends its data only with the query', async () => {
    const page = await open('fragment without cache');
    await page.feedAll();
    const serverNode = document.querySelector('p');
    const { client } = createBrowserClient({ exchanges: withoutCache, resolve: () => new Promise(() => {}) });
    const root = page.hydrate(client);
    await tick();
    await tick();

    expect(root.textContent).toBe('Name of x likes: 7 balance: undefined');
    expect(root.querySelector('p')).toBe(serverNode);
    expect(page.render.chunks.join('').match(/Name of x/g)).toHaveLength(2);
  });

  describe('with a ref that holds class scalars itself', () => {
    const hour = () => new Date('2026-12-30T08:00:00Z').getHours();

    const zone = process.env.TZ;

    afterEach(() => {
      vi.stubEnv('TZ', zone);
    });

    it.each(['zoned price', 'utc price', 'plain price', 'date price'] as const)(
      'hydrates in place although the browser is in another time zone: %s',
      async (fixture) => {
        vi.stubEnv('TZ', 'UTC');
        expect(hour()).toBe(8);
        const page = await open(fixture);
        await page.feedAll();
        const serverNodes = [...document.querySelectorAll('p')];
        const serverText = document.body.textContent;

        vi.stubEnv('TZ', 'Asia/Seoul');
        expect(hour()).toBe(17);
        priceFallbacks.count = 0;
        const { client, requests } = createBrowserClient();
        const root = page.hydrate(client);
        await tick();
        await tick();

        expect(root.textContent).toBe(serverText);
        expect(root.textContent).toBe(`Price5 at ${Date.UTC(2026, 11, 30, 8)}slow likes: 7`);
        expect([...root.querySelectorAll('p')]).toEqual(serverNodes);
        expect(priceFallbacks.count).toBe(0);
        expect(requests).toEqual([]);
      },
    );

    const time = Date.UTC(2026, 11, 30, 8);

    it.each([
      ['a plain field changed', 'zoned price', 'zoned', 6, `6 at ${time}`],
      ['the server had no time', 'price without times', 'zoned', 5, `5 at ${time}`],
      ['the browser has no time', 'zoned price', null, 5, '5 at null'],
    ] as const)('notices a change before hydration: %s', async (_name, fixture, kind, amount, text) => {
      const page = await open(fixture);
      const { client } = createBrowserClient({ resolve: (operation) => answerPrice(operation, kind, { amount }) });
      const root = page.hydrate(client);
      while (!root.textContent.includes('[price]') && (await page.feedNext()));

      await client.query(GetPrice, { id: 'x' }, { fetchPolicy: 'network-only' });
      await tick();
      expect(root.textContent).toBe('Price[price]');

      await expectReports([/^Hydration key miss/], async () => {
        await page.feedAll();
        await tick();
      });
      expect(root.querySelector('p')!.textContent).toBe(text);
    });
  });

  it.each(['late card', 'late cards'] as const)('hydrates a late fragment in place: %s', async (fixture) => {
    const page = await open(fixture);
    await page.feedAll();
    const serverNodes = [...document.querySelectorAll('p')];
    const serverText = document.body.textContent;
    const { client, requests } = createBrowserClient();
    const root = page.hydrate(client);
    await tick();
    await tick();

    expect(root.textContent).toBe(serverText);
    expect([...root.querySelectorAll('p')]).toEqual(serverNodes);
    expect(requests).toEqual([]);

    // What a fragment sends does not grow with the list.
    const sent = [...page.render.chunks.join('').matchAll(/"(mearie:\w+)":(\w+)|\["(mearie:\w+)"\]=(\w+)/g)];
    expect(sent.length).toBe(2);
    for (const [entry] of sent) expect(entry.length).toBeLessThan(40);
  });

  it('shows what the browser held before hydration in place of what a fragment was rendered with', async () => {
    const page = await open('fragment');
    await page.feedAll();
    const { client, requests } = createBrowserClient({ resolve: (operation) => answerUser(operation, { likes: 8 }) });
    await client.query(GetUserCard, { id: 'x' });

    const root = page.hydrate(client);
    await tick();
    await tick();
    expect(root.textContent).toBe('Name of x likes: 8 balance: 100');
    expect(requests).toEqual(['GetUserCard:{"id":"x"}']);
  });

  it.each(['cache-and-network', 'network-only'] as const)('requests once after hydration for %s', async (fixture) => {
    const gate = Promise.withResolvers<void>();
    const { requests, root } = await openFinished(fixture, {
      resolve: (operation) => gate.promise.then(() => answerUser(operation, { name: 'Newer' })),
    });
    expect(root.textContent).toBe('Name of x');
    expect(requests).toEqual([GET_X]);

    gate.resolve();
    await tick();
    expect(root.textContent).toBe('Newer');
    expect(requests).toEqual([GET_X]);
  });

  it('never requests for cache-only', async () => {
    const { render, serverText, requests, root } = await openFinished('cache-only', {
      // With the default policy, ignoring the policy of the query would go unnoticed, as the cache has the data.
      exchanges: (http) => [cacheExchange({ fetchPolicy: 'network-only' }), http],
    });

    expect(render.requests).toEqual([GET_X]);
    expect(serverText).toBe('x likes: 7');
    expect(root.textContent).toBe('x likes: 7');
    expect(requests).toEqual([]);
  });

  it('keeps the data from the server when the request after hydration fails', async () => {
    const { requests, root } = await openFinished('network-only', {
      resolve: () => Promise.reject(new Error('Offline')),
    });

    expect(root.textContent).toBe('Name of x');
    expect(requests).toEqual([GET_X]);
  });

  it('serializes data and requests once without cacheExchange', async () => {
    const gate = Promise.withResolvers<void>();
    const { render, requests, root } = await openFinished('without cache', {
      exchanges: withoutCache,
      resolve: (operation) => gate.promise.then(() => answerUser(operation, { likes: 9 })),
    });

    expect(render.chunks.join('')).not.toContain('mearie:');
    expect(root.textContent).toBe('x likes: 7');
    expect(requests).toEqual(['GetUserLikes:{"id":"x"}']);

    gate.resolve();
    await tick();
    expect(root.textContent).toBe('x likes: 9');
    expect(requests).toHaveLength(1);
  });
});

describe('when Solid ends hydration before the server has answered', () => {
  const SERVER_TEXT = 'Name of x likes: 7 balance: 100';
  const withDedup = (http: Exchange): Exchange[] => [dedupExchange(), cacheExchange(), http];

  /** Hydrates a page with a tab that is closed by then, while the server still loads its data. */
  const openEarly = async (fixture: FixtureName, options?: Partial<Options>) => {
    const page = await open(fixture);
    const { client, requests } = createBrowserClient({
      resolve: (operation) => answerUser(operation, { name: 'Browser', likes: 9 }),
      ...options,
    });
    const root = page.hydrate(client);
    await tick();
    if (fixture.includes('open')) {
      expect(root.textContent).toBe('[a]');
      controls.setOpen(false);
    }
    // `dedupExchange` holds a request back for a turn of the event loop.
    for (let i = 0; i < 3; i += 1) await tick();
    expect(root.textContent).toBe('closed');

    return { ...page, client, requests, root };
  };

  const openTab = async () => {
    controls.setOpen(true);
    await tick();
    await tick();
  };

  /** Cuts the response off, as Solid notices once the page has loaded. */
  const cutOff = async () => {
    document.dispatchEvent(new Event('DOMContentLoaded'));
    for (let i = 0; i < 3; i += 1) await tick();
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['the user has closed the tab', 'open tab', 'before'],
    ['the user has closed the tab', 'open tab', 'after'],
    ['nothing reads the query', 'tab', 'before'],
    ['nothing reads the query', 'tab', 'after'],
    ['nothing reads the query, with dedupExchange', 'tab', 'after', { exchanges: withDedup }],
  ] as const)(
    'waits for the server when %s, and the tab opens again: %s, %s the data',
    async (_reason, fixture, when, options?: Partial<Options>) => {
      const { requests, root, feedAll, client } = await openEarly(fixture, options);
      expect(requests).toEqual([]);

      if (when === 'before') {
        await openTab();
        expect(root.textContent).toBe('[a]');
      }
      await feedAll();
      await tick();
      if (when === 'after') await openTab();
      // The balance is an instance of a class, or reading it would have failed.
      expect(root.textContent).toBe(SERVER_TEXT);
      expect(requests).toEqual([]);

      await client.mutation(LikeUser, { id: 'x' });
      await tick();
      expect(root.textContent).toBe('Name of x likes: 9 balance: 100');
    },
  );

  it('requests at once when the variables have changed, and ignores what the server sends for the old ones', async () => {
    const { requests, root, feedAll } = await openEarly('tab');

    controls.setId('y');
    for (let i = 0; i < 3; i += 1) await tick();
    expect(requests).toEqual(['GetUser:{"id":"y"}']);

    await feedAll();
    await tick();
    await openTab();
    expect(root.textContent).toBe('Browser likes: 9 balance: 100');
    expect(requests).toEqual(['GetUser:{"id":"y"}']);

    // What the server has sent is in the cache.
    controls.setId('x');
    for (let i = 0; i < 3; i += 1) await tick();
    expect(root.textContent).toBe(SERVER_TEXT);
    expect(requests).toEqual(['GetUser:{"id":"y"}']);
  });

  it('requests at once when the variables change together with the removal, with dedupExchange', async () => {
    const page = await open('open tab');
    const { client, requests } = createBrowserClient({ exchanges: withDedup });
    page.hydrate(client);
    await tick();

    controls.setOpen(false);
    controls.setId('y');
    for (let i = 0; i < 3; i += 1) await tick();
    expect(requests).toEqual(['GetUser:{"id":"y"}']);

    await page.feedAll();
    await tick();
    expect(requests).toEqual(['GetUser:{"id":"y"}']);
  });

  it('requests once when the response is cut off', async () => {
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    const { requests, root } = await openEarly('tab');
    expect(requests).toEqual([]);

    await cutOff();
    expect(requests).toEqual([GET_X]);
    await openTab();
    expect(root.textContent).toBe('Browser likes: 9 balance: 100');
    expect(requests).toEqual([GET_X]);
  });

  it('sends a refetch at once, and keeps its answer when the server sends an older one', async () => {
    const { requests, root, feedAll } = await openEarly('tab');

    await controls.refetch();
    expect(requests).toEqual([GET_X]);
    await openTab();
    expect(root.textContent).toBe('Browser likes: 9 balance: 100');

    await feedAll();
    for (let i = 0; i < 3; i += 1) await tick();
    expect(root.textContent).toBe('Browser likes: 9 balance: 100');
    expect(requests).toEqual([GET_X]);
  });

  it('goes on waiting for the server when a refetch fails', async () => {
    const { requests, root, feedAll } = await openEarly('tab', {
      resolve: () => Promise.reject(new Error('Offline')),
    });

    await expect(controls.refetch()).rejects.toBeInstanceOf(AggregatedError);
    await openTab();
    expect(root.textContent).toBe('[a]');

    await feedAll();
    await tick();
    expect(root.textContent).toBe(SERVER_TEXT);
    expect(requests).toEqual([GET_X]);
  });

  it.each(['the data arrives', 'the response is cut off'])(
    'leaves nothing behind when the component is gone before %s',
    async (end) => {
      const executed: string[] = [];
      const track: Exchange = ({ forward }) => ({
        name: 'track',
        io: (ops$) =>
          pipe(
            ops$,
            tap((operation) => void executed.push(operation.variant)),
            forward,
          ),
      });
      if (end === 'the response is cut off') vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
      const { requests, root, feedAll } = await openEarly('tab', {
        exchanges: (http) => [track, cacheExchange(), http],
      });

      controls.setMounted(false);
      await tick();
      await (end === 'the data arrives' ? feedAll() : cutOff());
      for (let i = 0; i < 3; i += 1) await tick();

      expect(root.textContent).toBe('');
      expect([...executed, ...requests]).toEqual([]);
    },
  );

  it('shows the answer of a refetch that arrived before hydration ended', async () => {
    const page = await open('slow likes and tab');
    const { client, requests } = createBrowserClient({
      resolve: (operation) => answerUser(operation, { name: 'Browser', likes: 9 }),
    });
    const root = page.hydrate(client);
    await tick();

    let isSettled = false;
    const refetched = controls.refetch().then(() => {
      isSettled = true;
    });
    await tick();
    expect(requests).toEqual([GET_X]);

    // Hydration ends with this chunk, while the server still loads the user.
    await page.feedNext();
    await tick();
    expect(isSettled).toBe(true);
    await refetched;
    await openTab();
    expect(root.textContent).toBe('slow likes: 7Browser likes: 9 balance: 100');

    await page.feedAll();
    await tick();
    expect(root.textContent).toBe('slow likes: 7Browser likes: 9 balance: 100');
    expect(requests).toEqual([GET_X]);
  });

  it('requests again for variables whose server error was already shown', async () => {
    const { requests, root } = await openFinished('tab error', {
      resolve: (operation) => answerUser(operation, { likes: 9 }),
    });
    await openTab();
    expect(root.textContent).toBe('failed: 1 error(s) occurred, No such user');

    controls.setId('y');
    await tick();
    expect(root.textContent).toBe('Name of y likes: 9 balance: 100');
    controls.setId('x');
    await tick();
    expect(root.textContent).toBe('Name of x likes: 9 balance: 100');
    expect(requests).toEqual(['GetUser:{"id":"y"}', GET_X]);
  });

  it('requests at once for a query that took the place of a waiting one', async () => {
    const page = await open('slow likes and replaced query');
    const { client, requests } = createBrowserClient({ resolve: (operation) => answerUser(operation, { likes: 9 }) });
    const root = page.hydrate(client);
    await tick();

    const unreadId = root.querySelector('b')!.textContent;
    const id = Promise.withResolvers<string>();
    controls.replaceWith(id.promise);
    await tick();
    await page.feedNext();
    await tick();
    // Without the same id, the new query could not take the data of the old one by mistake.
    expect(root.textContent).toBe(`${unreadId}slow likes: 7`);
    expect(requests).toEqual([]);

    // Hydration has ended by now, and the server still loads the data of the query that is gone.
    id.resolve('y');
    await tick();
    await tick();
    expect(requests).toEqual(['GetUserLikes:{"id":"y"}']);
    expect(root.textContent).toBe('y likes: 9slow likes: 7');

    await page.feedAll();
    await tick();
    expect(requests).toEqual(['GetUserLikes:{"id":"y"}']);
    expect(root.textContent).toBe('y likes: 9slow likes: 7');
  });

  it('waits for a query that got its variables while another boundary was still hydrating', async () => {
    const page = await open('slow likes and tab waterfall');
    const { client, requests } = createBrowserClient({ resolve: (operation) => answerUser(operation, { likes: 9 }) });
    const root = page.hydrate(client);
    await tick();
    controls.setOpen(false);
    await tick();

    await page.feedNext();
    await tick();
    await page.feedNext();
    await tick();
    expect(root.textContent).toBe('slow likes: 7closed');
    expect(requests).toEqual([]);

    await page.feedAll();
    await openTab();
    expect(root.textContent).toBe('slow likes: 7Name of x, x-next likes: 7');
    expect(requests).toEqual([]);
  });

  it('does not request when hydration ends just before the data is applied', async () => {
    const page = await open('open tab');
    const { client, requests } = createBrowserClient();
    page.hydrate(client);
    await tick();

    controls.setOpen(false);
    await page.feedNext();
    for (let i = 0; i < 3; i += 1) await tick();
    expect(requests).toEqual([]);
  });

  it('sends what the request throws after the wait to the error boundary', async () => {
    const { client, root, feedAll } = await openEarly('tab network-only');
    vi.spyOn(client, 'executeQuery').mockImplementation(() => {
      throw new RangeError('Invalid time value');
    });

    await feedAll();
    await openTab();
    expect(root.textContent).toBe('unexpected: RangeError: Invalid time value');
  });

  it('leaves a query that still waits alone when the error of another one is reset', async () => {
    const { requests, root, feedNext, feedAll } = await openEarly('tab error and slow user');
    await feedNext();
    await openTab();
    const text = 'failed: 1 error(s) occurred, No such user';
    expect(root.textContent).toBe(text);

    controls.reset();
    await tick();
    expect(root.textContent).toBe(text);

    await feedAll();
    await tick();
    expect(root.textContent).toBe(text);
    expect(requests).toEqual([]);
  });

  it('shows the data of the server even if the browser is offline', async () => {
    const { root, feedAll } = await openEarly('open tab', { resolve: () => Promise.reject(new Error('Offline')) });
    await feedAll();
    await openTab();

    expect(root.textContent).toBe(SERVER_TEXT);
  });

  it.each(['tab error', 'error open tab'] as const)(
    'takes over the error of the server, which only a refetch replaces: %s',
    async (fixture) => {
      const text = 'failed: 1 error(s) occurred, No such user';
      const { requests, root, feedAll } = await openEarly(fixture);
      await feedAll();
      await openTab();
      expect(root.textContent).toBe(text);

      controls.reset();
      await tick();
      expect(root.textContent).toBe(text);
      expect(requests).toEqual([]);

      await controls.refetch();
      expect(root.textContent).toBe('Browser likes: 9 balance: 100');
      expect(requests).toEqual([GET_X]);
    },
  );

  it.each([
    ['tab cache-and-network', undefined, SERVER_TEXT, 'Browser likes: 9 balance: 100'],
    ['tab network-only', undefined, SERVER_TEXT, 'Browser likes: 9 balance: 100'],
    ['tab without cache', withoutCache, 'likes: 7', 'likes: 9'],
  ] as const)('requests once, after the data of the server: %s', async (fixture, exchanges, before, after) => {
    const gate = Promise.withResolvers<void>();
    const { requests, root, feedAll } = await openEarly(fixture, {
      ...(exchanges && { exchanges }),
      resolve: (operation) => gate.promise.then(() => answerUser(operation, { name: 'Browser', likes: 9 })),
    });
    expect(requests).toEqual([]);

    await feedAll();
    await openTab();
    expect(root.textContent).toBe(before);
    expect(requests).toHaveLength(1);

    gate.resolve();
    await tick();
    await tick();
    expect(root.textContent).toBe(after);
    expect(requests).toHaveLength(1);
  });

  it.each(['tab cache-and-network', 'tab network-only'] as const)(
    'keeps the data of the server when the request after it fails: %s',
    async (fixture) => {
      const { requests, root, feedAll } = await openEarly(fixture, {
        resolve: () => Promise.reject(new Error('Offline')),
      });
      await feedAll();
      await openTab();

      expect(root.textContent).toBe(SERVER_TEXT);
      expect(requests).toEqual([GET_X]);
    },
  );

  it('does not go back to the data of the server once there was other data', async () => {
    const { requests, root, feedAll } = await openEarly('tab network-only', {
      resolve: (operation) =>
        (operation.variables as { id: string }).id === 'y'
          ? answerUser(operation, { name: 'Browser', likes: 9 })
          : new Promise(() => {}),
    });
    controls.setId('y');
    await tick();
    await openTab();
    expect(root.textContent).toBe('Browser likes: 9 balance: 100');

    controls.setId('x');
    await tick();
    await feedAll();
    await tick();
    expect(root.textContent).toBe('Browser likes: 9 balance: 100');
    expect(requests).toEqual(['GetUser:{"id":"y"}', GET_X]);
  });

  it('requests when the server rendered the query with other variables', async () => {
    const { requests, root, feedAll } = await openEarly('tab error for another user');
    await feedAll();
    await openTab();

    expect(root.textContent).toBe('Browser likes: 9 balance: 100');
    expect(requests).toEqual([GET_X]);
  });

  it('waits for each query on its own', async () => {
    const { requests, root, feedNext, feedAll, client } = await openEarly('tab two users');
    await feedNext();
    await tick();

    // The first query follows the cache by now, although the second one still waits.
    await client.mutation(LikeUser, { id: 'x' });
    controls.setOpen(true);
    await tick();
    expect(root.textContent).toBe('[a]');
    expect(requests).toEqual(['LikeUser:{"id":"x"}']);

    await feedAll();
    await tick();
    expect([...root.querySelectorAll('p')].map((node) => node.textContent)).toEqual(['Name of x', 'likes: 7']);
    expect(requests).toEqual(['LikeUser:{"id":"x"}']);
  });

  it('waits for a query whose variables come from another one', async () => {
    const { requests, root, feedAll } = await openEarly('open tab waterfall');
    expect(requests).toEqual([]);
    await feedAll();
    await openTab();

    expect(root.textContent).toBe('Name of x, x-next likes: 7');
    expect(requests).toEqual([]);
  });

  it('waits for a query of a boundary that was hydrated late', async () => {
    const page = await open('late tab');
    const { client, requests } = createBrowserClient();
    const root = page.hydrate(client);
    await tick();
    await page.feedNext();
    await tick();
    await tick();
    expect(root.textContent).toBe('slow likes: 7closed');
    expect(requests).toEqual([]);

    await page.feedAll();
    await openTab();
    expect(root.textContent).toBe(`slow likes: 7${SERVER_TEXT}`);
    expect(requests).toEqual([]);
  });

  it('requests what the server did not get to, as nothing reads it there', async () => {
    const { requests, root, feedAll } = await openEarly('tab waterfall');
    await feedAll();
    await openTab();

    expect(root.textContent).toBe('Name of x, x-next likes: 9');
    expect(requests).toEqual(['GetUserLikes:{"id":"x-next"}']);
  });
});

describe('initialData and skip', () => {
  it('renders initialData on the server without waiting, then requests once', async () => {
    const gate = Promise.withResolvers<void>();
    const { render, serverText, requests, root } = await openFinished('initialData', {
      resolve: (operation) => gate.promise.then(() => answerUser(operation)),
    });

    expect(render.chunks[0]).toContain('Seed</p>');
    expect(render.requests).toEqual([]);
    expect(serverText).toBe('Seed');
    expect(root.textContent).toBe('Seed');
    expect(requests).toEqual([GET_X]);

    gate.resolve();
    await tick();
    expect(root.textContent).toBe('Name of x');
    expect(requests).toEqual([GET_X]);
  });

  it('keeps initialData when the request after hydration fails', async () => {
    const { requests, root } = await openFinished('initialData', {
      resolve: () => Promise.reject(new Error('Offline')),
    });

    expect(root.textContent).toBe('Seed');
    expect(requests).toEqual([GET_X]);
  });

  it('replaces initialData with what the cache got from another query, without a request', async () => {
    const { serverText, requests, root } = await openFinished('initialData cached');

    expect(serverText).toBe('SeedName of x');
    expect(root.textContent).toBe('Name of xName of x');
    expect(requests).toEqual([]);
  });

  it('keeps skip undefined through hydration', async () => {
    const { render, serverText, requests, root } = await openFinished('skip');

    expect(render.requests).toEqual([]);
    expect(serverText).toBe('skipped');
    expect(root.textContent).toBe('skipped');
    expect(requests).toEqual([]);

    controls.setSkip(false);
    await tick();
    expect(root.textContent).toBe('Name of x');
    expect(requests).toEqual([GET_X]);
  });

  it('keeps initialData of a skipped query through hydration', async () => {
    const { render, serverText, requests, root } = await openFinished('skip with initialData');

    expect([...render.requests, ...requests]).toEqual([]);
    expect(serverText).toBe('Seed');
    expect(root.textContent).toBe('Seed');
  });
});

describe('refetch after hydration', () => {
  it.each(['cache-first', 'cache-and-network', 'network-only', 'initialData', 'skip'] as const)(
    'requests once and shows the result: %s',
    async (fixture) => {
      let answers = 0;
      const { requests, root } = await openFinished(fixture, {
        resolve: (operation) => answerUser(operation, { name: `Answer ${(answers += 1)}` }),
      });
      const before = requests.length;

      await controls.refetch();
      expect(root.textContent).toBe(`Answer ${before + 1}`);
      expect(requests).toHaveLength(before + 1);
    },
  );

  it.each([
    ['cacheExchange', undefined],
    ['dedupExchange', (http: Exchange) => [dedupExchange(), cacheExchange(), http]],
  ])('works while chunks are still arriving: %s', async (_name, exchanges) => {
    const page = await open('two users');
    const { client, requests } = createBrowserClient({
      ...(exchanges && { exchanges }),
      resolve: (operation) => answerUser(operation, { name: 'Newer', likes: 9 }),
    });
    const root = page.hydrate(client);
    while (!root.textContent.includes('Name of x') && (await page.feedNext()));
    expect(root.textContent).toBe('[b]Name of x');

    await controls.refetch();
    expect(root.textContent).toBe('[b]Newer');

    await page.feedAll();
    await tick();
    expect(root.textContent).toBe('slow likes: 7Newer');
    expect(requests).toEqual([GET_X]);
  });

  it('keeps receiving cache updates', async () => {
    let name = 'First';
    const { client, root } = await openFinished('cache-first', {
      resolve: (operation) => answerUser(operation, { name }),
    });
    await controls.refetch();
    expect(root.textContent).toBe('First');

    name = 'Second';
    await client.query(GetUser, { id: 'x' }, { fetchPolicy: 'network-only' });
    await tick();
    expect(root.textContent).toBe('Second');
  });

  it('keeps the screen when it fails', async () => {
    const { requests, root } = await openFinished('cache-first', {
      resolve: () => Promise.reject(new Error('Offline')),
    });

    await expect(controls.refetch()).rejects.toBeInstanceOf(AggregatedError);
    expect(root.textContent).toBe('Name of x');
    expect(requests).toEqual([GET_X]);
  });

  it.each([
    'error',
    'error cache-first',
    'error cache-and-network',
    'error network-only',
    'error without cache',
  ] as const)('recovers from an error that came from the server: %s', async (fixture) => {
    let isOnline = false;
    const { requests, root } = await openFinished(fixture, {
      ...(fixture === 'error without cache' && { exchanges: withoutCache }),
      resolve: (operation) => (isOnline ? answerUser(operation) : Promise.reject(new Error('Offline'))),
    });
    expect(root.textContent).toContain('failed');
    const before = requests.length;

    await expect(controls.refetch()).rejects.toBeInstanceOf(AggregatedError);
    expect(root.textContent).toContain('failed');

    isOnline = true;
    await controls.refetch();
    expect(root.textContent).toBe('Name of x');
    expect(requests).toHaveLength(before + 2);
  });
});

describe('refetch after a server error', () => {
  it.each([
    ['cacheExchange', undefined],
    ['dedupExchange', (http: Exchange) => [dedupExchange(), cacheExchange(), http]],
  ])('settles when the fetch policy changes meanwhile: %s', async (_name, exchanges) => {
    for (let delay = 0; delay < 16; delay += 1) {
      const answer = Promise.withResolvers<void>();
      const { root } = await openFinished('error changing policy', {
        ...(exchanges && { exchanges }),
        resolve: (operation) => answer.promise.then(() => answerUser(operation)),
      });
      expect(root.textContent).toContain('failed');

      let state = 'waiting';
      const refetched = controls.refetch().then(() => {
        state = 'resolved';
      });
      await tick();
      await tick();
      answer.resolve();
      for (let i = 0; i < delay; i += 1) await Promise.resolve();
      controls.setFetchPolicy('cache-only');
      await tick();
      await tick();

      expect(state).toBe('resolved');
      await refetched;
      expect(root.textContent).toBe('Name of x');
    }
  });
});

describe('mutations', () => {
  it('hydrates the queries created after a mutation, and lets it be called on both sides', async () => {
    const { render, serverText, root, requests } = await openFinished('mutation', {
      resolve: (operation) => Promise.resolve(answerUser(operation, { likes: 8 })),
    });
    expect(render.requests.toSorted()).toEqual([GET_X, 'LikeUser:{"id":"x"}']);
    expect(render.errors).toEqual([]);
    expect(render.activeOperations).toBe(0);
    expect(render.chunks.join('')).not.toContain('liking');

    expect(root.textContent).toBe(serverText);
    expect(root.textContent).toBe('Name of x likes: 7');
    expect(requests).toEqual([]);

    const promise = controls.like();
    await Promise.resolve();
    expect(root.textContent).toBe('Name of x likes: 7 liking');

    await promise;
    await tick();
    expect(root.textContent).toBe('Name of x likes: 8');
    expect(requests).toEqual(['LikeUser:{"id":"x"}']);
  });

  it('hydrates a component whose body calls a mutation', async () => {
    const page = await open('mutation on creation');
    await page.feedAll();
    const serverNode = document.querySelector('p');
    expect(serverNode!.textContent).toBe('Name of x likes: 7');

    const answer = Promise.withResolvers<void>();
    const { client, requests } = createBrowserClient({
      resolve: (operation) => answer.promise.then(() => answerUser(operation, { likes: 8 })),
    });
    const root = page.hydrate(client);
    await tick();
    expect(root.textContent).toBe('Name of x likes: 7 liking');

    answer.resolve();
    await tick();
    expect(root.textContent).toBe('Name of x likes: 8');
    expect(root.querySelector('p')).toBe(serverNode);
    expect(requests).toEqual(['LikeUser:{"id":"x"}']);
  });
});

describe('subscriptions', () => {
  const makeEvent = (name: string) => makeResult({ userChanged: { __typename: 'User', id: 'x', name } });

  /** Gives every subscription of a client an event at once, and later the ones from the test. */
  const mockEvents = (client: Client) => {
    const events = makeSubject<OperationResult>();
    const execute = vi
      .spyOn(client, 'executeSubscription')
      .mockImplementation(() => merge(fromValue(makeEvent('Current')), events.source));

    return { execute, emit: (name: string) => events.next(makeEvent(name)) };
  };

  it('does not subscribe on the server and subscribes after hydration', async () => {
    const page = await open('subscription');
    await page.feedAll();
    expect(page.render.subscriptions).toEqual([]);
    expect(page.render.activeOperations).toBe(0);
    expect(page.render.chunks.join('')).not.toContain('UserChanged');

    const serverNode = document.querySelector('p');
    const { client, requests } = createBrowserClient();
    const { execute, emit } = mockEvents(client);

    const root = page.hydrate(client);
    expect(root.textContent).toBe('Name of x, event: none');
    expect(execute).not.toHaveBeenCalled();

    await tick();
    expect(root.textContent).toBe('Name of x, event: Current');
    emit('Next');
    await tick();
    expect(root.textContent).toBe('Name of x, event: Next');
    expect(root.querySelector('p')).toBe(serverNode);
    expect(execute).toHaveBeenCalledTimes(1);
    // The query was created after the subscription, so it finds its data only if the ids are the same on both sides.
    expect(requests).toEqual([]);
  });

  it('shows an event also where the page is hydrated after it', async () => {
    const page = await open('late subscription');
    const { client, requests } = createBrowserClient();
    const { execute } = mockEvents(client);

    const root = page.hydrate(client);
    await tick();
    expect(root.textContent).toBe('Current[a]');

    await page.feedAll();
    await tick();
    expect([...root.querySelectorAll('p')].map((node) => node.textContent)).toEqual(['Current', 'slow likes: 7']);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([]);
  });
});

describe('server errors', () => {
  it('hydrates a server error into the error boundary', async () => {
    const { render, serverText, requests, root } = await openFinished('error');

    expect(render.errors).toEqual(['failed: 1 error(s) occurred, No such user']);
    expect(serverText).toBe('failed: 1 error(s) occurred, No such user');
    expect(root.textContent).toBe(serverText);

    const error = caught.error as AggregatedError;
    expect(isAggregatedError(error)).toBe(true);
    expect(isGraphQLError(error.errors[0])).toBe(true);
    expect(error.errors[0]).toMatchObject({
      message: 'No such user',
      path: ['user'],
      locations: [{ line: 1, column: 2 }],
      extensions: { code: 'NOT_FOUND' },
    });
    expect(requests).toEqual([]);
  });

  it('does not request after a server error for cache-first', async () => {
    const { requests } = await openFinished('error cache-first');

    expect(requests).toEqual([]);
  });

  it('keeps a server error while an option loads again and turns out the same', async () => {
    const { requests, root, serverText } = await openFinished('error changing policy');
    const answer = Promise.withResolvers<FetchPolicy>();

    // Solid waits for a promise that a memo returns, so the option loads like one that comes from an async memo.
    controls.setFetchPolicy(answer.promise as unknown as FetchPolicy);
    await tick();
    expect(root.textContent).toBe(serverText);

    answer.resolve('cache-first');
    await tick();
    await tick();
    expect(root.textContent).toBe(serverText);
    expect(requests).toEqual([]);

    await controls.refetch();
    expect(root.textContent).toBe('Name of x');
  });

  it('leaves a cache-only miss of the server once the browser has the data, without a request', async () => {
    const { client, requests, root, serverText } = await openFinished('error cache-only');
    expect(serverText).toBe('failed: 1 error(s) occurred, Query data not found in cache');
    expect(root.textContent).toBe(serverText);
    expect(requests).toEqual([]);

    await client.query(GetUser, { id: 'x' }, { fetchPolicy: 'network-only' });
    await tick();
    expect(root.textContent).toBe('Name of x');
    expect(requests).toEqual([GET_X]);
  });

  it.each(['error cache-and-network', 'error network-only', 'error without cache'] as const)(
    'requests once after a server error for policies that request after hydration: %s',
    async (fixture) => {
      const { requests, root } = await openFinished(fixture, {
        ...(fixture === 'error without cache' && { exchanges: withoutCache }),
      });

      expect(requests).toEqual([GET_X]);
      expect(root.textContent).toBe('Name of x');
    },
  );

  it.each([
    ['the browser does not have it either', false],
    ['the browser has it', true],
  ])('hydrates a fragment without data into the error boundary until it is reset: %s', async (_name, isCached) => {
    const page = await open('error fragment');
    await page.feedAll();
    const { client, requests } = createBrowserClient({
      resolve: (operation) => answerUser(operation, { likes: operation.artifact.name === 'LikeUser' ? 8 : 7 }),
    });
    if (isCached) await client.query(GetUserCard, { id: 'gone' });
    const before = [...requests];

    const root = page.hydrate(client);
    await tick();
    await tick();
    const texts = () => [...root.querySelectorAll('p')].map((node) => node.textContent);
    expect(texts()).toEqual(['Name of x', 'unexpected: Error: Fragment data not found']);
    expect(requests).toEqual(before);

    if (!isCached) {
      controls.reset();
      await tick();
      expect(texts()).toEqual(['Name of x', 'unexpected: Error: Fragment data not found']);
      await client.query(GetUserCard, { id: 'gone' });
    }
    controls.reset();
    await tick();
    expect(texts()).toEqual(['Name of x', 'Name of gone likes: 7 balance: 100']);

    await client.mutation(LikeUser, { id: 'gone' });
    await tick();
    expect(texts()).toEqual(['Name of x', 'Name of gone likes: 8 balance: 100']);
  });

  it('hydrates a @required violation in a fragment into the error boundary, and follows the cache', async () => {
    let name: string | null = null;
    const { render, serverText, client, requests, root } = await openFinished('error required fragment', {
      resolve: (operation) => answerUser(operation, { name }),
    });
    const text = "failed: 1 error(s) occurred, Required field '.name' is null";
    expect(serverText).toBe(text);
    expect(render.errors).toEqual([text]);
    expect(render.activeOperations).toBe(0);
    expect(root.textContent).toBe(text);
    expect(isExchangeError((caught.error as AggregatedError).errors[0], 'required')).toBe(true);
    expect(requests).toEqual([]);

    controls.reset();
    await tick();
    expect(root.textContent).toBe(text);

    name = 'Repaired';
    await client.query(GetUserCard, { id: 'x' }, { fetchPolicy: 'network-only' });
    await tick();
    expect(root.textContent).toBe('Repaired likes: 7');
  });

  it.each([
    ['missing data', 'error loading ref', 'gone', 'unexpected: Error: Fragment data not found'],
    ['a violation', 'error required loading ref', 'x', "failed: 1 error(s) occurred, Required field '.name' is null"],
  ] as const)('keeps an error from the server while the ref loads again: %s', async (_name, fixture, id, text) => {
    const { render, serverText, client, requests, root } = await openFinished(fixture);
    expect(serverText).toBe(text);
    expect(render.errors).toEqual([text.replace('unexpected: ', '')]);
    expect(root.textContent).toBe(text);

    for (let round = 0; round < 2; round += 1) {
      controls.reload();
      await tick();
      await tick();
      expect(root.textContent).toBe(text);
    }
    expect(requests).toEqual([]);

    await client.query(GetUserCard, { id }, { fetchPolicy: 'network-only' });
    controls.reset();
    await tick();
    expect(root.textContent).toBe(`Name of ${id}`);
  });

  it('replaces a @required violation from the server with what the browser held before hydration', async () => {
    const page = await open('error required fragment');
    await page.feedAll();
    const { client } = createBrowserClient();
    await client.query(GetUserCard, { id: 'x' });

    const root = page.hydrate(client);
    await tick();
    await tick();
    expect(root.textContent).toBe('Name of x likes: 7');
  });

  it('sends only the message of errors other than GraphQL errors', async () => {
    const { render, root } = await openFinished('exchange error');

    expect(render.chunks.join('')).toContain('Bad gateway');
    expect(render.chunks.join('')).not.toContain('10.0.0.1');
    expect(root.textContent).toBe('failed: 1 error(s) occurred, Bad gateway');
    const [error] = (caught.error as AggregatedError).errors;
    expect(isExchangeError(error, 'hydration')).toBe(true);
  });
});

describe('server render', () => {
  it('does not throw in renderToString', async () => {
    const { chunks, requests, errors, activeOperations } = await renderOnServer('streaming', { mode: 'string' });

    expect(chunks.join('')).toContain('[a]');
    expect(chunks.join('')).not.toContain('mearie:');
    expect(errors).toEqual([]);
    // Solid swallows what a query throws here, but such a query would not get to its request.
    expect(requests).toHaveLength(3);
    expect(activeOperations).toBe(0);
  });

  // The response would never end if the new component waited for something that is gone with the old one.
  it.each(['read in the body', 'child before a read', 'card beside a read in the body'] as const)(
    'gives a component that Solid creates again the same answer: %s',
    { timeout: 2000 },
    async (fixture) => {
      const { render, serverText, client, requests, root } = await openFinished(fixture);

      expect(serverText).toContain('Name of x');
      expect(serverText).toContain('likes: 7');
      expect(render.requests).toHaveLength(2);
      expect(render.activeOperations).toBe(0);
      expect(root.textContent).toBe(serverText);
      expect(requests).toEqual([]);

      await client.mutation(LikeUser, { id: 'x' });
      expect(requests).toEqual(['LikeUser:{"id":"x"}']);
    },
  );

  it('requests once for a component that Solid creates again without a cache', { timeout: 2000 }, async () => {
    const { chunks, requests, activeOperations } = await renderOnServer('read in the body without cache');

    expect(requests).toEqual(['GetUser:{"id":"x"}', 'GetUserLikes:{"id":"x"}']);
    expect(chunks.join('')).toContain('Name of x likes: 7');
    expect(activeOperations).toBe(0);
  });

  it('ends the response if a query is gone before it has an answer', { timeout: 2000 }, async () => {
    const { chunks, requests, activeOperations } = await renderOnServer('dropped query');

    expect(requests).toEqual(['GetUser:{"id":"x"}', 'GetUserLikes:{"id":"x"}']);
    expect(chunks.join('')).toContain('Name of x');
    expect(activeOperations).toBe(0);
  });

  it('tears down operations when the response is aborted', async () => {
    const aborted = await renderOnServer('streaming', { abortAfterShell: true });
    expect(aborted.requests).toHaveLength(3);
    expect(aborted.chunks.join('')).not.toContain('Name of x');
    expect(aborted.activeOperations).toBe(0);

    const finished = await renderOnServer('streaming');
    expect(finished.requests).toHaveLength(3);
    expect(finished.activeOperations).toBe(0);
  });
});
