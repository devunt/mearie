import { getOwner, onCleanup } from 'solid-js';
import { getHydrationWriter } from '@solidjs/web';

/** Passes values on until the function that it returns is called. */
export type Run<T> = (next: (value: T) => void, fail: (error: unknown) => void) => () => void;

type Flight = { first: Promise<unknown>; close: () => void; holders: number };

/** The flights of each render by the id of the memo, as it is in Solid. There is one writer for each render. */
const flights = new WeakMap<object, Map<string, Flight>>();

const open = <T>(run: Run<T>): Flight => {
  const { promise, resolve, reject } = Promise.withResolvers<T | void>();
  const stop = run(resolve, reject);
  // The page is sent once, so only the first value counts.
  promise.then(stop, stop);

  const close = (): void => {
    stop();
    // The response waits for every promise that a memo has given.
    resolve();
  };
  return { first: promise, close, holders: 0 };
};

/**
 * Gives the first value of a run. For a memo on the server.
 *
 * If a component reads in its body what is still loading, Solid drops it and creates it again later. The memo of the new
 * component has the same id, and Solid gives it the answer of the old one. So this ends the run only when no memo has
 * taken over.
 * @internal
 * @param run - Starts the run.
 * @returns A promise of the first value.
 */
export const takeFirst = <T>(run: Run<T>): Promise<T> => {
  const id = getOwner()?.id;
  const writer = getHydrationWriter();

  let flight: Flight | undefined;
  if (writer && id !== undefined) {
    const known = flights.get(writer) ?? new Map<string, Flight>();
    flights.set(writer, known);
    flight = known.get(id) ?? open(run);
    known.set(id, flight);
  }
  const held = flight ?? open(run);

  held.holders += 1;
  onCleanup(() => {
    held.holders -= 1;
    // Solid creates the component again right after this.
    queueMicrotask(() => {
      if (held.holders === 0) held.close();
    });
  });

  return held.first as Promise<T>;
};
