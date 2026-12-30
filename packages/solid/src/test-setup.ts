import { afterEach, expect } from 'vitest';

const DIAGNOSTIC = /^\[[A-Z_]+\]/;

const diagnostics: string[] = [];

const record = (value: unknown): void => {
  const message = value instanceof Error ? value.message : value;
  if (typeof message === 'string' && DIAGNOSTIC.test(message)) {
    diagnostics.push(message);
  }
};

for (const method of ['warn', 'error'] as const) {
  const original = console[method];
  console[method] = (...args: unknown[]) => {
    record(args[0]);
    original(...args);
  };
}

afterEach(() => {
  expect(diagnostics.splice(0), 'Solid reported diagnostics during the test').toEqual([]);
});
