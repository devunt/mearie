import { Errored, Loading, NoHydration, Show, createMemo, createSignal, getOwner, untrack } from 'solid-js';
import { generateHydrationScript, isServer, renderToStream, renderToString, type JSX } from '@solidjs/web';
import type { Client, DataOf, Exchange, FetchPolicy, FragmentRefs, Operation, OperationResult } from '@mearie/core';
import {
  AggregatedError,
  ExchangeError,
  GraphQLError,
  cacheExchange,
  dedupExchange,
  isAggregatedError,
} from '@mearie/core';
import { pipe, tap } from '@mearie/core/stream';
import { ClientProvider } from './client-provider.ts';
import { createFragment } from './create-fragment.ts';
import { createMutation } from './create-mutation.ts';
import { createQuery } from './create-query.ts';
import { createSubscription } from './create-subscription.ts';
import {
  GetPrice,
  GetUser,
  GetUserCard,
  GetUserCards,
  GetUserLikes,
  LikeUser,
  Money,
  PriceCard,
  RequiredCard,
  type TimeKind,
  UserCard,
  UserChanged,
} from './test-schema.ts';
import { createTestClient } from './test-utils.tsx';

type Resolve = Parameters<typeof createTestClient>[0]['resolve'];
type RequestOperation = Parameters<Resolve>[0];
type Policy = { fetchPolicy?: FetchPolicy };

type Fixture = {
  App: (props: { clients: Client[] }) => JSX.Element;
  /** The requests the server answers, as `name:id`. Those of one step are answered together. */
  steps: string[][];
  answer?: Resolve;
  exchanges?: (http: Exchange) => Exchange[];
  /** The number of clients on the page. */
  clients?: number;
};

/** The error the innermost `<Errored>` of the page was given last. */
export const caught: { error: unknown } = { error: undefined };

/** Every balance `Profile` and `Card` read, in order. The markup cannot tell which of them the server had formatted. */
export const balances: unknown[] = [];

/** What the component of the page that was created last can do. */
export const controls: {
  like: () => Promise<unknown>;
  refetch: () => Promise<void>;
  /** Loads the ref again, which stays the same. */
  reload: () => void;
  reset: () => void;
  setFetchPolicy: (fetchPolicy: FetchPolicy) => void;
  setId: (id: string) => void;
  /** Removes or adds the component. */
  setMounted: (isMounted: boolean) => void;
  /** Puts a component with a query for this id in the place of another one. */
  replaceWith: (id: Promise<string>) => void;
  /** Opens or closes the tab. */
  setOpen: (isOpen: boolean) => void;
  setSkip: (skip: boolean) => void;
} = {
  like: () => Promise.reject(new Error('No component was created')),
  refetch: () => Promise.reject(new Error('No component was created')),
  reload: () => {},
  reset: () => {},
  setFetchPolicy: () => {},
  setId: () => {},
  setMounted: () => {},
  replaceWith: () => {},
  setOpen: () => {},
  setSkip: () => {},
};

const Profile = (props: { id: string } & Policy) => {
  const query = createQuery(
    GetUser,
    () => ({ id: props.id }),
    () => ({ fetchPolicy: props.fetchPolicy }),
  );
  controls.refetch = query.refetch;
  const readBalance = () => {
    const balance = query.data.user?.balance;
    balances.push(balance);
    return balance;
  };

  return (
    <p>
      {`${query.data.user?.name} likes: ${query.data.user?.likes} balance: ${query.data.user?.balance.constructor.name} ${readBalance()?.amount}`}
    </p>
  );
};

const Name = (props: { id: string } & Policy) => {
  const query = createQuery(
    GetUser,
    () => ({ id: props.id }),
    () => ({ fetchPolicy: props.fetchPolicy }),
  );
  controls.refetch = query.refetch;

  return <p>{query.data.user?.name}</p>;
};

const seed: DataOf<typeof GetUser> = {
  user: { __typename: 'User', id: 'x', name: 'Seed', likes: 0, balance: new Money(1) },
};

const SeededName = (props: { id: string } & Policy) => {
  const query = createQuery(
    GetUser,
    () => ({ id: props.id }),
    () => ({ initialData: seed, fetchPolicy: props.fetchPolicy }),
  );
  controls.refetch = query.refetch;

  return <p>{query.data.user?.name}</p>;
};

const SkippedName = (props: { id: string; initialData?: DataOf<typeof GetUser> }) => {
  const [skip, setSkip] = createSignal(true);
  const query = createQuery(
    GetUser,
    () => ({ id: props.id }),
    () => ({ skip: skip(), initialData: props.initialData }),
  );
  controls.refetch = query.refetch;
  controls.setSkip = setSkip;

  return <p>{query.data === undefined ? 'skipped' : query.data.user?.name}</p>;
};

const Likes = (props: { id: string }) => {
  const query = createQuery(GetUserLikes, () => ({ id: props.id }));

  return <p>{`${query.data.user?.id} likes: ${query.data.user?.likes}`}</p>;
};

/** Reads in its body what is still loading, so that Solid creates it again. */
const NameAndLikes = (props: { id: string }) => {
  const query = createQuery(GetUser, () => ({ id: props.id }));
  const likes = createQuery(GetUserLikes, () => ({ id: props.id }));
  const name = untrack(() => query.data.user?.name);

  return <p>{`${name} likes: ${likes.data.user?.likes}`}</p>;
};

/** Creates a component before it reads what is still loading, so that Solid creates that component again. */
const NameBelowLikes = (props: { id: string }) => {
  const query = createQuery(GetUser, () => ({ id: props.id }));
  const content = createMemo(() => {
    const likes = <Likes id={props.id} />;
    const name = query.data.user?.name;
    return (
      <>
        {likes}
        <h2>{name}</h2>
      </>
    );
  });

  return <>{content()}</>;
};

const LikesAndCard = (props: { user: FragmentRefs<'UserCard'>; id: string }) => {
  const likes = createQuery(GetUserLikes, () => ({ id: props.id }));
  const card = createFragment(UserCard, () => props.user);
  const count = untrack(() => likes.data.user?.likes);

  return <p>{`${card.data.name} likes: ${count}`}</p>;
};

const LikesAndCardOwner = (props: { id: string }) => {
  const query = createQuery(GetUserCard, () => ({ id: props.id }));

  return <LikesAndCard user={query.data.user!} id={props.id} />;
};

const Preload = (props: { id: string }) => {
  createQuery(GetUserLikes, () => ({ id: props.id }));

  return <p>preloaded</p>;
};

/** As `NameBelowLikes`, but Solid does not create the component again. */
const NameWithoutPreload = (props: { id: string }) => {
  const query = createQuery(GetUser, () => ({ id: props.id }));
  let isFirst = true;
  const content = createMemo(() => {
    const preload = isFirst && <Preload id={props.id} />;
    isFirst = false;
    const name = query.data.user?.name;
    return (
      <>
        <h2>{name}</h2>
        {preload}
      </>
    );
  });

  return <>{content()}</>;
};

const NextUser = (props: { id: string }) => {
  const query = createQuery(GetUser, () => ({ id: props.id }));
  const next = createQuery(GetUserLikes, () => ({ id: `${query.data.user?.id}-next` }));

  return <p>{`${query.data.user?.name}, ${next.data.user?.id} likes: ${next.data.user?.likes}`}</p>;
};

/** Creates a mutation before its query, and calls it while the server renders, and if asked to in the browser, too. */
const LikedUser = (props: { id: string; onCreation?: boolean }) => {
  const [likeUser, state] = createMutation(LikeUser);
  const query = createQuery(GetUser, () => ({ id: props.id }));
  controls.like = () => likeUser({ id: props.id });
  if (isServer || props.onCreation) void controls.like().then(() => {});

  return <p>{`${query.data.user?.name} likes: ${query.data.user?.likes}${state.loading ? ' liking' : ''}`}</p>;
};

/** Creates a subscription before its query. */
const LiveUser = (props: { id: string }) => {
  const subscription = createSubscription(UserChanged, () => ({ id: props.id }));
  const query = createQuery(GetUser, () => ({ id: props.id }));

  return <p>{`${query.data.user?.name}, event: ${subscription.data?.userChanged.name ?? 'none'}`}</p>;
};

/** Shows the events of a subscription also in a boundary that is hydrated later. */
const LateEvent = (props: { id: string }) => {
  const subscription = createSubscription(UserChanged, () => ({ id: props.id }));

  return (
    <>
      <h2>{subscription.data?.userChanged.name ?? 'none'}</h2>
      <Boundary name="a">
        <p>{subscription.data?.userChanged.name ?? 'none'}</p>
        <Likes id="slow" />
      </Boundary>
    </>
  );
};

const CachedLikes = (props: { id: string }) => {
  const query = createQuery(
    GetUser,
    () => ({ id: props.id }),
    () => ({ fetchPolicy: 'cache-first' }),
  );
  const cached = createQuery(
    GetUserLikes,
    () => ({ id: query.data.user!.id }),
    () => ({ fetchPolicy: 'cache-only' }),
  );

  return <p>{`${cached.data.user?.id} likes: ${cached.data.user?.likes}`}</p>;
};

const Card = (props: { user: FragmentRefs<'UserCard'> | null }) => {
  const card = createFragment(UserCard, () => props.user);
  const readBalance = () => {
    const balance = card.data?.balance;
    balances.push(balance);
    return balance;
  };

  return <p>{`${card.data?.name} likes: ${card.data?.likes} balance: ${readBalance()?.amount}`}</p>;
};

const CardOwner = (props: { id: string }) => {
  const query = createQuery(GetUserCard, () => ({ id: props.id }));

  return <Card user={query.data.user} />;
};

const RequiredCardOwner = (props: { id: string }) => {
  const query = createQuery(GetUserCard, () => ({ id: props.id }));
  const card = createFragment(
    RequiredCard,
    () => query.data.user as unknown as FragmentRefs<'RequiredCard'> | undefined,
  );

  return <p>{`${card.data?.name} likes: ${card.data?.likes}`}</p>;
};

/** Shows a card whose ref comes from an async memo. */
const LoadingRefCard = (props: { id: string }) => {
  const query = createQuery(GetUserCard, () => ({ id: 'x' }));
  const [version, setVersion] = createSignal(0);
  controls.reload = () => {
    setVersion((current) => current + 1);
  };
  const id = createMemo(() => {
    void version();
    void query.data.user;
    return Promise.resolve(props.id);
  });
  const card = createFragment(
    RequiredCard,
    () => ({ __fragmentRef: `User:${id()}` }) as unknown as FragmentRefs<'RequiredCard'>,
  );

  return <p>{card.data.name}</p>;
};

const Cards = (props: { users: FragmentRefs<'UserCard'>[] }) => {
  const cards = createFragment(UserCard, () => props.users);

  return <p>{cards.data.map((card) => `${card.name} likes: ${card.likes}`).join(', ')}</p>;
};

const GroupOwner = (props: { id: string }) => {
  const query = createQuery(GetUserCards, () => ({ id: props.id }));

  return <Cards users={query.data.users} />;
};

/** Shows a card once another query of the same boundary has its data, and the id of its user before that. */
const LateCard = () => {
  const [id, setId] = createSignal('x');
  controls.setId = setId;
  const query = createQuery(GetUserCard, () => ({ id: id() }));

  return (
    <>
      <h2>{query.data.user?.id}</h2>
      <Boundary name="b">
        <Card user={query.data.user} />
        <Likes id="slow" />
      </Boundary>
    </>
  );
};

const LateCards = () => {
  const [id, setId] = createSignal('x');
  controls.setId = setId;
  const query = createQuery(GetUserCards, () => ({ id: id() }));

  return (
    <>
      <h2>{query.data.users[0]?.id}</h2>
      <Boundary name="b">
        <Cards users={query.data.users} />
        <Likes id="slow" />
      </Boundary>
    </>
  );
};

/** The number of times the page mounted the fallback around a price. The server counts its own. */
export const priceFallbacks = { count: 0 };

const PriceFallback = () => {
  priceFallbacks.count += 1;
  return <i>[price]</i>;
};

const PriceView = (props: { price: FragmentRefs<'PriceCard'> }) => {
  const card = createFragment(PriceCard, () => props.price);

  return <p>{`${card.data.amount} at ${card.data.at && Number(card.data.at)}`}</p>;
};

/** Hydrates the price once another query of the same boundary has its data, but the query for it with the heading. */
const LatePrice = () => {
  const query = createQuery(GetPrice, () => ({ id: 'x' }));

  return (
    <>
      <h2>{query.data.price && 'Price'}</h2>
      <Loading fallback={<PriceFallback />}>
        <PriceView price={query.data.price} />
        <Likes id="slow" />
      </Loading>
    </>
  );
};

/** Creates the fragment before the server has its data, outside of the boundary that shows it. */
const OuterCard = (props: { id: string }) => {
  const query = createQuery(GetUserCard, () => ({ id: props.id }));
  const card = createFragment(UserCard, () => query.data.user);

  return (
    <Boundary name="a">
      <p>{`${card.data?.name} likes: ${card.data?.likes}`}</p>
    </Boundary>
  );
};

const PolicyName = () => {
  const [fetchPolicy, setFetchPolicy] = createSignal<FetchPolicy>('cache-first');
  controls.setFetchPolicy = setFetchPolicy;

  return <Name id="x" fetchPolicy={fetchPolicy()} />;
};

const Boundary = (props: { name: string; children: JSX.Element }) => (
  <Loading fallback={<i>{`[${props.name}]`}</i>}>{props.children}</Loading>
);

const describeError = (error: unknown): string =>
  isAggregatedError(error)
    ? `failed: ${error.message}, ${error.errors.map((item) => item.message).join(', ')}`
    : `unexpected: ${String(error)}`;

const Failing = (props: { client: Client } & Policy) => (
  <ClientProvider client={props.client}>
    <Errored
      fallback={(error) => {
        caught.error = error();
        return <p>{describeError(error())}</p>;
      }}
    >
      <Boundary name="a">
        <Name id="x" fetchPolicy={props.fetchPolicy} />
      </Boundary>
    </Errored>
  </ClientProvider>
);

/** Shows its children only while it is open. */
const Tab = (props: { isOpen?: boolean; children: JSX.Element }) => {
  const [isOpen, setOpen] = createSignal(untrack(() => props.isOpen ?? false));
  controls.setOpen = setOpen;

  return (
    <Show when={isOpen()} fallback={<b>closed</b>}>
      <Errored
        fallback={(error, reset) => {
          controls.reset = reset;
          return <p>{describeError(error())}</p>;
        }}
      >
        <Boundary name="a">{props.children}</Boundary>
      </Errored>
    </Show>
  );
};

type TabProps = { isOpen?: boolean; id?: string } & Policy;

/** Queries a user that only the tab shows. */
const UserTab = (props: TabProps) => {
  const [id, setId] = createSignal(untrack(() => props.id ?? 'x'));
  controls.setId = setId;
  const query = createQuery(
    GetUser,
    () => ({ id: id() }),
    () => ({ fetchPolicy: props.fetchPolicy }),
  );
  controls.refetch = query.refetch;

  return (
    <Tab isOpen={props.isOpen}>
      <p>{`${query.data.user?.name} likes: ${query.data.user?.likes} balance: ${query.data.user?.balance.format()}`}</p>
    </Tab>
  );
};

const LikesTab = () => {
  const query = createQuery(GetUserLikes, () => ({ id: 'x' }));

  return (
    <Tab>
      <p>{`likes: ${query.data.user?.likes}`}</p>
    </Tab>
  );
};

const TwoUsersTab = () => {
  const first = createQuery(GetUser, () => ({ id: 'x' }));
  const second = createQuery(GetUserLikes, () => ({ id: 'slow' }));

  return (
    <Tab>
      <p>{first.data.user?.name}</p>
      <p>{`likes: ${second.data.user?.likes}`}</p>
    </Tab>
  );
};

/** The variables of the second query come from the first one. */
const NextUserTab = (props: { isOpen?: boolean }) => {
  const query = createQuery(GetUser, () => ({ id: 'x' }));
  const next = createQuery(GetUserLikes, () => ({ id: `${query.data.user?.id}-next` }));

  return (
    <Tab isOpen={props.isOpen}>
      <p>{`${query.data.user?.name}, ${next.data.user?.id} likes: ${next.data.user?.likes}`}</p>
    </Tab>
  );
};

const UnreadUser = () => {
  const ownerId = getOwner()?.id;
  createQuery(GetUser, () => ({ id: 'x' }));

  return <b>{`[${ownerId}]`}</b>;
};

/** Its boundary is inside, so that it takes the place of another component before it has its data. */
const NewLikes = (props: { id: string }) => {
  const ownerId = getOwner()?.id;
  const query = createQuery(GetUserLikes, () => ({ id: props.id }));

  return (
    <Boundary name={`${ownerId}`}>
      <p>{`${query.data.user?.id} likes: ${query.data.user?.likes}`}</p>
    </Boundary>
  );
};

/** Solid gives both components the same id, as one takes the place of the other. Both show it until there is data. */
const Replaced = () => {
  const [next, setNext] = createSignal<Promise<string>>();
  controls.replaceWith = (id) => void setNext(() => id);
  const id = createMemo(() => next() ?? '');

  return (
    <Show when={next()} fallback={<UnreadUser />}>
      <NewLikes id={id()} />
    </Show>
  );
};

/** Goes on hydrating until the server has the likes. */
const SlowLikes = () => (
  <Boundary name="b">
    <Likes id="slow" />
  </Boundary>
);

const tab = (Content: () => JSX.Element, rest?: Partial<Fixture>): Fixture => ({
  App: (props) => {
    const [isMounted, setMounted] = createSignal(true);
    controls.setMounted = setMounted;

    return (
      <ClientProvider client={props.clients[0]!}>
        <Show when={isMounted()}>
          <Content />
        </Show>
      </ClientProvider>
    );
  },
  steps: [['GetUser:x']],
  ...rest,
});

/** Answers with the user that has the requested id. A group consists of the user with its id and another one. */
export const answerUser = (
  operation: RequestOperation,
  user: { name?: string | null; likes?: number; balance?: null } = {},
): OperationResult => {
  const { id } = operation.variables as { id: string };
  if (operation.artifact.name === 'GetUserCards') {
    const users = [id, `${id}-next`].map((member) => ({
      __typename: 'User',
      id: member,
      name: `Name of ${member}`,
      likes: 7,
      balance: 100,
      ...user,
    }));
    return { operation, data: { users } };
  }

  const { name = `Name of ${id}`, likes = 7, balance = 100 } = user;
  const field = operation.artifact.name === 'LikeUser' ? 'likeUser' : 'user';

  const data: Record<string, unknown> = { __typename: 'User', id, likes };
  if (operation.artifact.name === 'GetUser' || operation.artifact.name === 'GetUserCard') {
    data.name = name;
    data.balance = balance;
  }

  return { operation, data: { [field]: data } };
};

/** Answers with a price whose times are parsed into objects of one kind, or are `null`. */
export const answerPrice = (
  operation: RequestOperation,
  kind: TimeKind | null,
  { amount = 5, date = '2026-12-30T08:00:00Z' }: { amount?: number; date?: string } = {},
): OperationResult => {
  const at = kind && `${kind} ${date}`;
  return { operation, data: { price: { amount, at, sale: { until: at }, history: [{ at }] } } };
};

const answerGraphQLError: Resolve = (operation) => ({
  operation,
  errors: [
    new GraphQLError('No such user', {
      path: ['user'],
      locations: [{ line: 1, column: 2 }],
      extensions: { code: 'NOT_FOUND' },
    }),
  ],
});

const single = (policy: Policy): Fixture => ({
  App: (props) => (
    <ClientProvider client={props.clients[0]!}>
      <Boundary name="a">
        <Name id="x" fetchPolicy={policy.fetchPolicy} />
      </Boundary>
    </ClientProvider>
  ),
  steps: [['GetUser:x']],
});

const failing = (policy: Policy, rest?: Partial<Fixture>): Fixture => ({
  App: (props) => <Failing client={props.clients[0]!} fetchPolicy={policy.fetchPolicy} />,
  steps: [['GetUser:x']],
  answer: answerGraphQLError,
  ...rest,
});

const price = (kind: TimeKind | null): Fixture => ({
  App: (props) => (
    <ClientProvider client={props.clients[0]!}>
      <Boundary name="a">
        <LatePrice />
      </Boundary>
    </ClientProvider>
  ),
  steps: [['GetPrice:x'], ['GetUserLikes:slow']],
  answer: (operation) =>
    operation.artifact.name === 'GetPrice' ? answerPrice(operation, kind) : answerUser(operation),
});

const withoutCache = (http: Exchange): Exchange[] => [http];

/** What the component reads first has loaded before the rest. */
const recreated = (View: (props: { id: string }) => JSX.Element, rest?: Partial<Fixture>): Fixture => ({
  App: (props) => (
    <ClientProvider client={props.clients[0]!}>
      <Boundary name="a">
        <View id="x" />
      </Boundary>
    </ClientProvider>
  ),
  steps: [['GetUser:x'], ['GetUserLikes:x']],
  ...rest,
});

const streaming: Fixture = {
  App: (props) => (
    <ClientProvider client={props.clients[0]!}>
      <h1>Users</h1>
      <Boundary name="a">
        <Profile id="x" />
      </Boundary>
      <Boundary name="b">
        <Profile id="y" />
        <Likes id="z" />
      </Boundary>
    </ClientProvider>
  ),
  steps: [['GetUser:x'], ['GetUser:y'], ['GetUserLikes:z']],
};

/** The user x has no name, and there is no data of any other. */
const loadingRef = (id: string): Fixture => ({
  App: (props) => (
    <ClientProvider client={props.clients[0]!}>
      <Errored
        fallback={(error, reset) => {
          controls.reset = reset;
          return <p>{describeError(error())}</p>;
        }}
      >
        <Boundary name="a">
          <LoadingRefCard id={id} />
        </Boundary>
      </Errored>
    </ClientProvider>
  ),
  steps: [['GetUserCard:x']],
  answer: (operation) => answerUser(operation, { name: null }),
});

export const fixtures = {
  streaming,
  // Boundary b depends on the entity that was sent for boundary a, which is still waiting for its other query.
  shared: {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <Name id="x" />
          <Name id="slow" />
        </Boundary>
        <Boundary name="b">
          <Likes id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:x'], ['GetUserLikes:x'], ['GetUser:slow']],
  },
  duplicate: {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <Name id="x" />
          <Name id="x" />
        </Boundary>
        <Boundary name="b">
          <Name id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:x']],
  },
  dedup: {
    ...streaming,
    exchanges: (http) => [dedupExchange(), cacheExchange(), http],
  },
  'read in the body': recreated((props) => <NameAndLikes id={props.id} />),
  'read in the body without cache': recreated((props) => <NameAndLikes id={props.id} />, {
    exchanges: withoutCache,
    answer: (operation) => answerUser(operation, { balance: null }),
  }),
  'child before a read': recreated((props) => <NameBelowLikes id={props.id} />),
  'card beside a read in the body': recreated((props) => <LikesAndCardOwner id={props.id} />, {
    steps: [['GetUserLikes:x'], ['GetUserCard:x']],
  }),
  // The query for the likes is gone once the user has loaded, and never gets an answer.
  'dropped query': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <NameWithoutPreload id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:x']],
  },
  // The likes grow from 6 to 7 on the server between the answers, so the second piece carries them again.
  late: {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <Profile id="1" />
        </Boundary>
        <Boundary name="b">
          <Likes id="1" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:1'], ['GetUserLikes:1']],
    answer: (operation) => answerUser(operation, { likes: operation.artifact.name === 'GetUser' ? 6 : 7 }),
  },
  fragment: {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <CardOwner id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUserCard:x']],
  },
  // The ref does not come from a query, so the server does not have its data.
  'error fragment': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <Name id="x" />
        </Boundary>
        <Errored
          fallback={(error, reset) => {
            controls.reset = reset;
            return <p>{describeError(error())}</p>;
          }}
        >
          <Card user={{ __fragmentRef: 'User:gone' } as unknown as FragmentRefs<'UserCard'>} />
        </Errored>
      </ClientProvider>
    ),
    steps: [['GetUser:x']],
  },
  // The user has no name.
  'error required fragment': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Errored
          fallback={(error, reset) => {
            caught.error = error();
            controls.reset = reset;
            return <p>{describeError(error())}</p>;
          }}
        >
          <Boundary name="a">
            <RequiredCardOwner id="x" />
          </Boundary>
        </Errored>
      </ClientProvider>
    ),
    steps: [['GetUserCard:x']],
    answer: (operation) => answerUser(operation, { name: null }),
  },
  'error loading ref': loadingRef('gone'),
  'error required loading ref': loadingRef('x'),
  // The card is hydrated with the last chunk. The user y is on the page as well, so that the server sends it.
  'late card': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <LateCard />
        </Boundary>
        <Boundary name="c">
          <CardOwner id="y" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUserCard:x'], ['GetUserCard:y'], ['GetUserLikes:slow']],
  },
  'late cards': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <LateCards />
        </Boundary>
        <Boundary name="c">
          <GroupOwner id="y" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUserCards:x'], ['GetUserCards:y'], ['GetUserLikes:slow']],
  },
  // There is no user x.
  'late empty card': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <LateCard />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUserCard:x'], ['GetUserLikes:slow']],
    answer: (operation) =>
      operation.artifact.name === 'GetUserCard' ? { operation, data: { user: null } } : answerUser(operation),
  },
  'outer fragment': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <OuterCard id="x" />
      </ClientProvider>
    ),
    steps: [['GetUserCard:x']],
  },
  // As in `late`, with a fragment in the second piece. The stream goes on after it.
  'late fragment': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <Profile id="1" />
        </Boundary>
        <Boundary name="b">
          <CardOwner id="1" />
        </Boundary>
        <Boundary name="c">
          <Likes id="slow" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:1'], ['GetUserCard:1'], ['GetUserLikes:slow']],
    answer: (operation) => answerUser(operation, { likes: operation.artifact.name === 'GetUser' ? 6 : 7 }),
  },
  // The variables of the second query come from the first one.
  waterfall: {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <NextUser id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:x'], ['GetUserLikes:x-next']],
  },
  'open tab': tab(() => <UserTab isOpen />),
  tab: tab(() => <UserTab />),
  'tab cache-and-network': tab(() => <UserTab fetchPolicy="cache-and-network" />),
  'tab network-only': tab(() => <UserTab fetchPolicy="network-only" />),
  'tab without cache': tab(() => <LikesTab />, { steps: [['GetUserLikes:x']], exchanges: withoutCache }),
  'tab two users': tab(() => <TwoUsersTab />, { steps: [['GetUser:x'], ['GetUserLikes:slow']] }),
  // The server sends the second query just before the response ends, so its data is not in the page.
  'tab waterfall': tab(() => <NextUserTab />),
  'open tab waterfall': tab(() => <NextUserTab isOpen />, { steps: [['GetUser:x'], ['GetUserLikes:x-next']] }),
  // The variables differ between the server and the browser, as with a value that depends on the device.
  'tab error for another user': tab(() => <UserTab id={isServer ? 'server' : 'x'} />, {
    steps: [['GetUser:server']],
    answer: answerGraphQLError,
  }),
  // The first query fails while the second one still loads.
  'tab error and slow user': tab(() => <TwoUsersTab />, {
    steps: [['GetUser:x'], ['GetUserLikes:slow']],
    answer: (operation) =>
      operation.artifact.name === 'GetUser' ? answerGraphQLError(operation) : answerUser(operation),
  }),
  // The tab is in a boundary that is hydrated late, while the server still loads the data for the tab.
  'late tab': tab(
    () => (
      <Boundary name="b">
        <Likes id="slow" />
        <UserTab />
      </Boundary>
    ),
    { steps: [['GetUserLikes:slow'], ['GetUser:x']] },
  ),
  'slow likes and tab': tab(
    () => (
      <>
        <SlowLikes />
        <UserTab />
      </>
    ),
    { steps: [['GetUserLikes:slow'], ['GetUser:x']] },
  ),
  'slow likes and tab waterfall': tab(
    () => (
      <>
        <SlowLikes />
        <NextUserTab isOpen />
      </>
    ),
    { steps: [['GetUser:x'], ['GetUserLikes:slow'], ['GetUserLikes:x-next']] },
  ),
  'slow likes and replaced query': tab(
    () => (
      <>
        <Replaced />
        <SlowLikes />
      </>
    ),
    { steps: [['GetUserLikes:slow'], ['GetUser:x']] },
  ),
  'tab error': tab(() => <UserTab />, { answer: answerGraphQLError }),
  'error open tab': tab(() => <UserTab isOpen />, { answer: answerGraphQLError }),
  mutation: {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <LikedUser id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:x', 'LikeUser:x']],
  },
  'mutation on creation': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <LikedUser id="x" onCreation />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:x', 'LikeUser:x']],
  },
  subscription: {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <LiveUser id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:x']],
  },
  'late subscription': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <LateEvent id="x" />
      </ClientProvider>
    ),
    steps: [['GetUserLikes:slow']],
  },
  // The shell waits for a query that is not inside <Loading>.
  blocking: {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Name id="x" />
      </ClientProvider>
    ),
    steps: [['GetUser:x']],
  },
  'cache-first': single({ fetchPolicy: 'cache-first' }),
  'cache-and-network': single({ fetchPolicy: 'cache-and-network' }),
  'network-only': single({ fetchPolicy: 'network-only' }),
  // The second query starts once the first one has filled the cache.
  'cache-only': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <CachedLikes id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:x']],
  },
  initialData: {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <SeededName id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [],
  },
  // The cache gets the user from the other query.
  'initialData cached': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <SeededName id="x" />
        </Boundary>
        <Boundary name="b">
          <Name id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:x']],
  },
  skip: {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <SkippedName id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [],
  },
  'skip with initialData': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <SkippedName id="x" initialData={seed} />
        </Boundary>
      </ClientProvider>
    ),
    steps: [],
  },
  // The first query is hydrated while the stream still waits for the second one.
  'two users': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="b">
          <Likes id="slow" />
        </Boundary>
        <Boundary name="a">
          <Name id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUser:x'], ['GetUserLikes:slow']],
  },
  error: failing({}),
  'error cache-first': failing({ fetchPolicy: 'cache-first' }),
  'error cache-and-network': failing({ fetchPolicy: 'cache-and-network' }),
  'error network-only': failing({ fetchPolicy: 'network-only' }),
  // The server requests nothing.
  'error cache-only': failing({ fetchPolicy: 'cache-only' }, { steps: [] }),
  'error without cache': failing({}, { exchanges: withoutCache }),
  'error changing policy': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Errored fallback={(error) => <p>{describeError(error())}</p>}>
          <Boundary name="a">
            <PolicyName />
          </Boundary>
        </Errored>
      </ClientProvider>
    ),
    steps: [['GetUser:x']],
    answer: answerGraphQLError,
  },
  'exchange error': failing(
    {},
    {
      answer: (operation) => ({
        operation,
        errors: [new ExchangeError('Bad gateway', { exchangeName: 'gateway', extensions: { upstream: '10.0.0.1' } })],
      }),
    },
  ),
  // The data goes into the page as it is, so it must not contain class scalars.
  'without cache': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <Likes id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUserLikes:x']],
    exchanges: withoutCache,
  },
  'static fragment': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <NoHydration>
          <Boundary name="a">
            <CardOwner id="x" />
          </Boundary>
        </NoHydration>
      </ClientProvider>
    ),
    steps: [['GetUserCard:x']],
  },
  'zoned price': price('zoned'),
  'utc price': price('utc'),
  'plain price': price('plain'),
  'date price': price('date'),
  'price without times': price(null),
  // The ref holds the data itself.
  'fragment without cache': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <CardOwner id="x" />
        </Boundary>
      </ClientProvider>
    ),
    steps: [['GetUserCard:x']],
    answer: (operation) => ({
      operation,
      data: { user: { __typename: 'User', id: 'x', name: 'Name of x', likes: 7, balance: null } },
    }),
    exchanges: withoutCache,
  },
  'two clients': {
    App: (props) => (
      <>
        <ClientProvider client={props.clients[0]!}>
          <Boundary name="a">
            <Name id="1" />
          </Boundary>
        </ClientProvider>
        <ClientProvider client={props.clients[1]!}>
          <Boundary name="b">
            <Name id="1" />
          </Boundary>
        </ClientProvider>
      </>
    ),
    steps: [['GetUser:1']],
    clients: 2,
  },
  'nested provider': {
    App: (props) => (
      <ClientProvider client={props.clients[0]!}>
        <Boundary name="a">
          <Name id="x" />
        </Boundary>
        <ClientProvider client={props.clients[0]!}>
          <Boundary name="b">
            <Likes id="y" />
          </Boundary>
        </ClientProvider>
      </ClientProvider>
    ),
    steps: [['GetUser:x'], ['GetUserLikes:y']],
  },
} satisfies Record<string, Fixture>;

export type FixtureName = keyof typeof fixtures;

export type RenderOptions = { mode?: 'stream' | 'string'; abortAfterShell?: boolean };

export type ServerRender = {
  fixture: FixtureName;
  head: string;
  chunks: string[];
  requests: string[];
  /** The names of the subscriptions that were executed. */
  subscriptions: string[];
  errors: string[];
  activeOperations: number;
};

/** Lets the timers and the microtasks of a render run until nothing is left but the answers it waits for. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

/**
 * Renders a fixture. Runs in the server build only, see `ssr-harness.ts`.
 * @param name - The fixture.
 * @param options - The options.
 * @param options.mode - Whether to use `renderToStream` or `renderToString`.
 * @param options.abortAfterShell - Whether to abort the response once the shell is out.
 * @returns What the server sent, requested and reported, and how many operations it left open.
 */
export const renderFixture = async (
  name: FixtureName,
  { mode = 'stream', abortAfterShell = false }: RenderOptions = {},
): Promise<ServerRender> => {
  const { App, steps, answer = answerUser, exchanges, clients: clientCount = 1 }: Fixture = fixtures[name];

  const active = new Set<string>();
  const subscriptions: string[] = [];
  const trackOperations: Exchange = ({ forward }) => ({
    name: 'track',
    io: (ops$) =>
      pipe(
        ops$,
        tap((operation: Operation) => {
          if (operation.variant === 'teardown') active.delete(operation.key);
          else active.add(operation.key);
          if (operation.variant === 'request' && operation.artifact.kind === 'subscription') {
            subscriptions.push(operation.artifact.name);
          }
        }),
        forward,
      ),
  });

  const waiting: { id: string; release: () => void }[] = [];
  const testClients = Array.from({ length: clientCount }, (_, index) =>
    createTestClient({
      resolve: (operation) =>
        new Promise((resolve) => {
          const { id } = operation.variables as { id: string };
          waiting.push({
            id: `${operation.artifact.name}:${id}`,
            release: () => {
              const result =
                clientCount > 1 ? answerUser(operation, { name: `Name from ${index}` }) : answer(operation);
              resolve(result);
            },
          });
        }),
      exchanges: (http) => [trackOperations, ...(exchanges?.(http) ?? [cacheExchange(), http])],
    }),
  );

  const chunks: string[] = [];
  const errors: string[] = [];
  const onError = (error: unknown): void => {
    errors.push(error instanceof AggregatedError ? describeError(error) : String(error));
  };
  const code = () => <App clients={testClients.map(({ client }) => client)} />;
  const finish = (): ServerRender => ({
    fixture: name,
    head: generateHydrationScript(),
    chunks,
    requests: testClients.flatMap(({ requests }) => requests),
    subscriptions,
    errors,
    activeOperations: active.size,
  });

  if (mode === 'string') {
    chunks.push(renderToString(code, { onError }));
    await settle();
    return finish();
  }

  const controller = new AbortController();
  const ended = Promise.withResolvers<void>();
  renderToStream(code, { onError, signal: controller.signal }).pipe({
    write: (chunk) => void chunks.push(chunk),
    end: () => ended.resolve(),
  });
  await settle();

  if (abortAfterShell) {
    controller.abort();
  } else {
    for (const step of steps) {
      for (const id of step) {
        const requests = waiting.filter((request) => request.id === id);
        if (requests.length === 0) throw new Error(`The server did not request ${id}`);
        for (const { release } of requests) release();
      }
      await settle();
    }
  }

  await ended.promise;
  await settle();
  return finish();
};
