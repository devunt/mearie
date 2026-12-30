import { action, createMemo, createOptimistic, createSignal } from 'solid-js';
import type { VariablesOf, DataOf, Artifact, MutationOptions, OperationResult } from '@mearie/core';
import { AggregatedError } from '@mearie/core';
import { pipe, take, collect } from '@mearie/core/stream';
import { useClient } from './client-provider.ts';

export type MutationResult<T extends Artifact<'mutation'>> =
  | {
      data: undefined;
      loading: true;
      error: undefined;
      metadata: OperationResult['metadata'];
    }
  | {
      data: DataOf<T> | undefined;
      loading: false;
      error: undefined;
      metadata: OperationResult['metadata'];
    }
  | {
      data: DataOf<T> | undefined;
      loading: false;
      error: AggregatedError;
      metadata: OperationResult['metadata'];
    };

export type CreateMutationOptions<T extends Artifact<'mutation'> = Artifact<'mutation'>> = MutationOptions<T>;

export type Mutation<T extends Artifact<'mutation'>> = [
  (
    ...[variables, options]: VariablesOf<T> extends Record<string, never>
      ? [undefined?, CreateMutationOptions<T>?]
      : [VariablesOf<T>, CreateMutationOptions<T>?]
  ) => Promise<DataOf<T>>,
  MutationResult<T>,
];

type State<T extends Artifact<'mutation'>> = {
  data: DataOf<T> | undefined;
  loading: boolean;
  error: AggregatedError | undefined;
  metadata: OperationResult['metadata'];
};

/** What the state becomes once a call has settled. A failed call has no `data`, so the previous one stays. */
type Outcome<T extends Artifact<'mutation'>> = Partial<Omit<State<T>, 'loading'>>;

export const createMutation = <T extends Artifact<'mutation'>>(mutation: T): Mutation<T> => {
  const client = useClient();

  let state: State<T> = { data: undefined, loading: false, error: undefined, metadata: undefined };

  // Within an action, Solid holds back a write to a signal until the action ends. An optimistic write shows at once, but
  // is undone by then. So the state goes into both.
  const [settled, setSettled] = createSignal(state);
  const [visible, setVisible] = createOptimistic<State<T> | undefined>();
  const current = () => visible() ?? settled();

  // Whoever reads one of these runs again only if that one changes.
  const data = createMemo(() => current().data);
  const loading = createMemo(() => current().loading);
  const error = createMemo(() => current().error);
  const metadata = createMemo(() => current().metadata);

  const show = (change: Partial<State<T>>): void => {
    state = { ...state, ...change };
    setSettled(state);
    setVisible(state);
  };

  let pending = 0;
  let last: Promise<Outcome<T>> | undefined;

  // On the server, `action` returns the function as it is, so calling this does nothing there.
  const track = action(function* (call: Promise<Outcome<T>>): Generator<Promise<Outcome<T>>, void, Outcome<T>> {
    last = call;
    pending += 1;
    show({ loading: true, error: undefined, metadata: undefined });

    let outcome: Outcome<T> = {};
    try {
      outcome = yield call;
    } catch (err) {
      if (err instanceof AggregatedError) outcome = { error: err };
    }

    pending -= 1;
    // The result is the one of the call that was started last, whichever settles last.
    show({ ...(last === call && outcome), loading: pending > 0 });
  });

  const send = async (variables?: VariablesOf<T>, options?: CreateMutationOptions<T>): Promise<Outcome<T>> => {
    const { data, errors, metadata } = await pipe(
      // @ts-expect-error - conditional signature makes this hard to type correctly
      client.executeMutation(mutation, variables, options),
      take(1),
      collect,
    );

    return errors && errors.length > 0
      ? { error: new AggregatedError(errors), metadata }
      : { data: data as DataOf<T>, metadata };
  };

  // Not an action itself, as it has to return a promise on the server, too.
  const execute = async (variables?: VariablesOf<T>, options?: CreateMutationOptions<T>): Promise<DataOf<T>> => {
    const call = send(variables, options);
    void track(call);

    const outcome = await call;
    if (outcome.error) throw outcome.error;
    return outcome.data!;
  };

  return [
    execute,
    {
      get data() {
        return data();
      },
      get loading() {
        return loading();
      },
      get error() {
        return error();
      },
      get metadata() {
        return metadata();
      },
    },
  ] as Mutation<T>;
};
