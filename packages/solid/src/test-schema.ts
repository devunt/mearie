import type { Artifact, ClientOptions, FragmentRefs, SchemaMeta } from '@mearie/core';

type Selection = Artifact['selections'][number];

/** A custom scalar that is a class instance, which the hydration serializer cannot carry. */
export class Money {
  readonly amount: number;
  // A proxy of the instance could not read it.
  readonly #text: string;

  constructor(amount: number) {
    this.amount = amount;
    this.#text = String(amount);
  }

  format(): string {
    return this.#text;
  }
}

/** `toJSON` and the enumerable fields depend on the time zone. */
class ZonedTime {
  readonly ts: number;
  readonly c: { hour: number };

  constructor(date: Date) {
    this.ts = date.getTime();
    this.c = { hour: date.getHours() };
  }

  valueOf(): number {
    return this.ts;
  }

  toJSON(): string {
    return `${this.c.hour}:00${new Date(this.ts).getTimezoneOffset()}`;
  }
}

/** The enumerable fields depend on the time zone, but `toJSON` does not. */
class UtcTime {
  readonly $d: Date;
  readonly $H: number;

  constructor(date: Date) {
    this.$d = date;
    this.$H = date.getHours();
  }

  valueOf(): number {
    return this.$d.getTime();
  }

  toJSON(): string {
    return this.$d.toISOString();
  }
}

class PlainTime {
  readonly hour: number;
  readonly ts: number;

  constructor(date: Date) {
    this.hour = date.getHours();
    this.ts = date.getTime();
  }

  valueOf(): number {
    return this.ts;
  }
}

const times = {
  zoned: (date: Date) => new ZonedTime(date),
  utc: (date: Date) => new UtcTime(date),
  plain: (date: Date) => new PlainTime(date),
  date: (date: Date) => date,
};

export type TimeKind = keyof typeof times;

type Time = ReturnType<(typeof times)[TimeKind]>;

type User = {
  __typename: 'User';
  id: string;
  name: string;
  likes: number;
  balance: Money;
};

type UserVariables = { id: string };

type Credit = { __typename: 'Cast' | 'Crew'; id: string; name: string };

type TestSchemaMeta = SchemaMeta<{
  scalars: { Money: Money; Time: Time };
  entities: {
    User: { keyFields: { id: string }; fields: 'id' | 'name' | 'likes' | 'balance' };
    Cast: { keyFields: { id: string }; fields: 'id' | 'name' };
    Crew: { keyFields: { id: string }; fields: 'id' | 'name' };
  };
  queryFields: 'user' | 'users' | 'credits' | 'price';
}>;

export const schema: TestSchemaMeta = {
  entities: { User: { keyFields: ['id'] }, Cast: { keyFields: ['id'] }, Crew: { keyFields: ['id'] } },
  inputs: {},
  // Only the types of the scalars are read from the schema.
  scalars: {} as TestSchemaMeta['scalars'],
};

export const scalars: ClientOptions<TestSchemaMeta>['scalars'] = {
  Money: {
    parse: (value) => new Money(value as number),
    serialize: (value) => value.amount,
  },
  // The server sends the kind of object that the time is parsed into, such as `utc 2026-12-30T08:00:00Z`.
  Time: {
    parse: (value) => {
      const [kind, date] = (value as string).split(' ') as [TimeKind, string];
      return times[kind](new Date(date));
    },
    serialize: (value) => new Date(Number(value)).toISOString(),
  },
};

const idVariableDefs: Artifact['variableDefs'] = [{ name: 'id', type: 'ID' }];

const typename: Selection = { kind: 'Field', name: '__typename', type: 'String' };
const id: Selection = { kind: 'Field', name: 'id', type: 'ID' };
const name: Selection = { kind: 'Field', name: 'name', type: 'String' };
const likes: Selection = { kind: 'Field', name: 'likes', type: 'Int' };
const balance: Selection = { kind: 'Field', name: 'balance', type: 'Money' };

const userField = (
  fieldName: string,
  selections: Selection[],
  options?: { nullable?: boolean; array?: boolean },
): Selection => ({
  kind: 'Field',
  name: fieldName,
  type: 'User',
  ...options,
  args: { id: { kind: 'variable', name: 'id' } },
  selections,
});

export const GetUser: Artifact<'query', 'GetUser', { user: User | null }, UserVariables> = {
  kind: 'query',
  name: 'GetUser',
  body: 'query GetUser($id: ID!) { user(id: $id) { __typename id name likes balance } }',
  selections: [userField('user', [typename, id, name, likes, balance], { nullable: true })],
  variableDefs: idVariableDefs,
};

export const GetUserLikes: Artifact<
  'query',
  'GetUserLikes',
  { user: Pick<User, '__typename' | 'id' | 'likes'> | null },
  UserVariables
> = {
  kind: 'query',
  name: 'GetUserLikes',
  body: 'query GetUserLikes($id: ID!) { user(id: $id) { __typename id likes } }',
  selections: [userField('user', [typename, id, likes], { nullable: true })],
  variableDefs: idVariableDefs,
};

export const GetRequiredUser: Artifact<
  'query',
  'GetRequiredUser',
  { user: Pick<User, '__typename' | 'id' | 'name'> | null },
  UserVariables
> = {
  kind: 'query',
  name: 'GetRequiredUser',
  body: 'query GetRequiredUser($id: ID!) { user(id: $id) { __typename id name @required(action: THROW) } }',
  selections: [
    userField(
      'user',
      [typename, id, { ...name, nullable: true, directives: [{ name: 'required', args: { action: 'THROW' } }] }],
      { nullable: true },
    ),
  ],
  variableDefs: idVariableDefs,
};

/** A list whose items are of different types, which may share an `id`. */
export const GetCredits: Artifact<'query', 'GetCredits', { credits: Credit[] }, UserVariables> = {
  kind: 'query',
  name: 'GetCredits',
  body: 'query GetCredits($id: ID!) { credits(id: $id) { __typename id name } }',
  selections: [
    {
      kind: 'Field',
      name: 'credits',
      type: 'Credit',
      array: true,
      args: { id: { kind: 'variable', name: 'id' } },
      selections: [typename, id, name],
    },
  ],
  variableDefs: idVariableDefs,
};

/** Variables that hold an object. */
export const SearchCredits: Artifact<'query', 'SearchCredits', { credits: Credit[] }, { filter: unknown }> = {
  kind: 'query',
  name: 'SearchCredits',
  body: 'query SearchCredits($filter: CreditFilter!) { credits(filter: $filter) { __typename id name } }',
  selections: [
    {
      kind: 'Field',
      name: 'credits',
      type: 'Credit',
      array: true,
      args: { filter: { kind: 'variable', name: 'filter' } },
      selections: [typename, id, name],
    },
  ],
  variableDefs: [{ name: 'filter', type: 'CreditFilter' }],
};

const userCardSelections = [typename, id, name, likes, balance];

export const UserCard: Artifact<'fragment', 'UserCard', User> = {
  kind: 'fragment',
  name: 'UserCard',
  body: 'fragment UserCard on User { __typename id name likes balance }',
  selections: userCardSelections,
};

/** Shows the user of a `UserCard`, too, but fails if there is no name. */
export const RequiredCard: Artifact<'fragment', 'RequiredCard', Pick<User, '__typename' | 'id' | 'name' | 'likes'>> = {
  kind: 'fragment',
  name: 'RequiredCard',
  body: 'fragment RequiredCard on User { __typename id name @required(action: THROW) likes }',
  selections: [
    typename,
    id,
    { ...name, nullable: true, directives: [{ name: 'required', args: { action: 'THROW' } }] },
    likes,
  ],
};

const userCardSpread: Selection = { kind: 'FragmentSpread', name: 'UserCard', selections: userCardSelections };

type UserCardRef = Pick<User, '__typename' | 'id'> & FragmentRefs<'UserCard'>;

export const GetUserCard: Artifact<'query', 'GetUserCard', { user: UserCardRef | null }, UserVariables> = {
  kind: 'query',
  name: 'GetUserCard',
  body: `query GetUserCard($id: ID!) { user(id: $id) { __typename id ...UserCard } } ${UserCard.body}`,
  selections: [userField('user', [typename, id, userCardSpread], { nullable: true })],
  variableDefs: idVariableDefs,
};

/** The members of a group, whose id is the variable. */
export const GetUserCards: Artifact<'query', 'GetUserCards', { users: UserCardRef[] }, UserVariables> = {
  kind: 'query',
  name: 'GetUserCards',
  body: `query GetUserCards($id: ID!) { users(id: $id) { __typename id ...UserCard } } ${UserCard.body}`,
  selections: [userField('users', [typename, id, userCardSpread], { array: true })],
  variableDefs: idVariableDefs,
};

type Price = {
  amount: number;
  at: Time | null;
  sale: { until: Time | null };
  history: { at: Time | null }[];
};

const time = (fieldName: string): Selection => ({ kind: 'Field', name: fieldName, type: 'Time', nullable: true });

const priceCardSelections: Selection[] = [
  { kind: 'Field', name: 'amount', type: 'Int' },
  time('at'),
  { kind: 'Field', name: 'sale', type: 'Sale', selections: [time('until')] },
  { kind: 'Field', name: 'history', type: 'PastPrice', array: true, selections: [time('at')] },
];

export const PriceCard: Artifact<'fragment', 'PriceCard', Price> = {
  kind: 'fragment',
  name: 'PriceCard',
  body: 'fragment PriceCard on Price { amount at sale { until } history { at } }',
  selections: priceCardSelections,
};

/** An object without a key, so that a ref to it holds the data itself. */
export const GetPrice: Artifact<'query', 'GetPrice', { price: FragmentRefs<'PriceCard'> }, UserVariables> = {
  kind: 'query',
  name: 'GetPrice',
  body: `query GetPrice($id: ID!) { price(id: $id) { ...PriceCard } } ${PriceCard.body}`,
  selections: [
    {
      kind: 'Field',
      name: 'price',
      type: 'Price',
      args: { id: { kind: 'variable', name: 'id' } },
      selections: [{ kind: 'FragmentSpread', name: 'PriceCard', selections: priceCardSelections }],
    },
  ],
  variableDefs: idVariableDefs,
};

export const LikeUser: Artifact<
  'mutation',
  'LikeUser',
  { likeUser: Pick<User, '__typename' | 'id' | 'likes'> },
  UserVariables
> = {
  kind: 'mutation',
  name: 'LikeUser',
  body: 'mutation LikeUser($id: ID!) { likeUser(id: $id) { __typename id likes } }',
  selections: [userField('likeUser', [typename, id, likes])],
  variableDefs: idVariableDefs,
};

export const UserChanged: Artifact<'subscription', 'UserChanged', { userChanged: User }, UserVariables> = {
  kind: 'subscription',
  name: 'UserChanged',
  body: 'subscription UserChanged($id: ID!) { userChanged(id: $id) { __typename id name likes balance } }',
  selections: [userField('userChanged', [typename, id, name, likes, balance])],
  variableDefs: idVariableDefs,
};
