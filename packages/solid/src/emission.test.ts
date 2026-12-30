import { createStore } from 'solid-js';
import { describe, expect, it } from 'vitest';
import { AggregatedError, ExchangeError, GraphQLError, type OperationError } from '@mearie/core';
import { copyPlain, createTag, itemKey, keepScalars, readTag, shouldThrow, type Emission } from './emission.ts';

const emit = (data?: unknown, ...errors: OperationError[]): Emission<unknown> => ({
  key: 'GetUser',
  data,
  error: errors.length > 0 ? new AggregatedError(errors) : undefined,
  metadata: undefined,
});

/** Creates the tag for a failed query, and the errors the browser gets from it. */
const transferErrors = (...errors: OperationError[]) => {
  const tag = createTag(emit(undefined, ...errors), 'error');
  const revived = readTag(structuredClone(tag), () => emit());
  return { tag, revived, errors: revived?.error?.errors ?? [] };
};

describe('createTag and readTag', () => {
  it('keeps the details of a GraphQL error', () => {
    const details = { path: ['user', 0], locations: [{ line: 1, column: 2 }], extensions: { code: 'NOT_FOUND' } };
    const { revived, errors } = transferErrors(new GraphQLError('No such user', details));

    expect(revived).toMatchObject({ key: 'GetUser', data: undefined });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(GraphQLError);
    expect(errors[0]).toMatchObject({ message: 'No such user', ...details });
  });

  it('keeps only the message of any other error', () => {
    const { tag, errors } = transferErrors(
      new ExchangeError('Bad gateway', {
        exchangeName: 'gateway',
        extensions: { upstream: '10.0.0.1' },
        cause: new Error('Refused'),
      }),
    );

    expect(tag).toEqual({ key: 'GetUser', from: 'error', errors: [{ message: 'Bad gateway', graphql: false }] });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ExchangeError);
    expect(errors[0]).toMatchObject({ message: 'Bad gateway', exchangeName: 'hydration', extensions: undefined });
    expect(errors[0]!.cause).toBeUndefined();
  });
});

describe('shouldThrow', () => {
  const data = { user: null };
  const failed = new GraphQLError('No such user');
  const required = new ExchangeError('Missing name', { exchangeName: 'required' });

  it.each([
    ['no error', emit(data), false],
    ['neither data nor an error', emit(), false],
    ['an error without data', emit(undefined, failed), true],
    ['a request error with data', emit(data, failed), false],
    ['a required error with data', emit(data, required), true],
    ['a required error among others with data', emit(data, failed, required), true],
  ])('decides for %s', (_, emission, expected) => {
    expect(shouldThrow(emission)).toBe(expected);
  });
});

describe('itemKey', () => {
  it('has no key without an id', () => {
    expect(itemKey({ __typename: 'User' })).toBeUndefined();
    expect(itemKey({ __typename: 'User', id: null })).toBeUndefined();
  });

  it('tells apart the ids of one type', () => {
    expect(itemKey({ __typename: 'User', id: '1' })).toBe(itemKey({ __typename: 'User', id: '1' }));
    expect(itemKey({ __typename: 'User', id: '1' })).not.toBe(itemKey({ __typename: 'User', id: '2' }));
    expect(itemKey({ __typename: 'User', id: 0 })).toBeDefined();
    expect(itemKey({ id: '1' })).toBeDefined();
  });

  it('tells apart the same id of different types', () => {
    expect(itemKey({ __typename: 'User', id: '1' })).not.toBe(itemKey({ __typename: 'Post', id: '1' }));
  });
});

describe('copyPlain', () => {
  it('keeps the cycles of what it copies', () => {
    type Node = { name: string; children: Node[]; parent?: Node };
    const child: Node = { name: 'child', children: [] };
    const parent: Node = { name: 'parent', children: [child] };
    child.parent = parent;

    const copy = copyPlain({ node: parent });
    expect(copy.node).not.toBe(parent);
    expect(copy.node.children[0]).not.toBe(child);
    expect(copy.node.children[0]!.name).toBe('child');
    expect(copy.node.children[0]!.parent).toBe(copy.node);
  });

  it('copies a field with any name', () => {
    const value = JSON.parse('{"__proto__":{"name":"Alice"}}') as object;
    expect(JSON.stringify(copyPlain(value))).toBe('{"__proto__":{"name":"Alice"}}');
  });
});

describe('keepScalars', () => {
  class Money {
    #amount = 100;
    format() {
      return `${this.#amount}`;
    }
  }

  it('keeps class instances out of a store, wherever they are', () => {
    const [root, inList, inObject] = [new Money(), new Money(), new Money()];
    const data = {
      root,
      users: [{ balance: inObject, history: [inList, null] }],
    };
    keepScalars(data);
    const [store] = createStore(data);

    expect(store.root).toBe(root);
    expect(store.users[0]!.balance).toBe(inObject);
    expect(store.users[0]!.history[0]).toBe(inList);
    expect(store.root.format()).toBe('100');
  });

  it('leaves the objects and lists of the data to the store', () => {
    const bare = Object.assign(Object.create(null) as object, { name: 'Bob' });
    const data = { users: [{ name: 'Alice' }], bare };
    keepScalars(data);
    const [store] = createStore(data);

    expect(store.users).not.toBe(data.users);
    expect(store.users[0]).not.toBe(data.users[0]);
    expect(store.bare).not.toBe(bare);
  });

  it('finds what a patch added to data that was given before', () => {
    const data = { users: [{ balance: new Money() }] };
    keepScalars(data);
    const added = new Money();
    const next = { users: [...data.users, { balance: added }] };
    keepScalars(next);

    expect(createStore(next)[0].users[1]!.balance).toBe(added);
  });

  it.each([undefined, null, 1, 'text'])('accepts %s', (value) => {
    expect(() => keepScalars(value)).not.toThrow();
  });
});
