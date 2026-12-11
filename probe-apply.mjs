/**
 * Load the plugin in isolation and run `apply()` against a mock context.
 *
 * A syntax check is not enough here: the crash was `ReferenceError` raised
 * *inside* apply, which only shows up when the function actually runs. This
 * harness invokes it with a permissive stub so any missing top-level binding
 * fails here instead of taking the DSH host down.
 */
import { apply } from './index.js';

const calls = [];

function makeCtx() {
  const ctx = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'fiber') return { config: {} };
        if (prop === 'on') {
          return (name) => {
            calls.push(`on:${String(name)}`);
            return () => {};
          };
        }
        if (prop === 'inject') {
          // Do NOT invoke the callback: real service wiring is not available.
          return (deps) => {
            calls.push(`inject:${JSON.stringify(deps)}`);
            return () => {};
          };
        }
        if (prop === 'effect') {
          return (fn, label) => {
            calls.push(`effect:${String(label ?? '')}`);
            try {
              fn();
            } catch (error) {
              throw new Error(`effect callback threw: ${String(error?.message ?? error)}`);
            }
            return () => {};
          };
        }
        if (prop === 'logger') return { info() {}, warn() {}, error() {} };
        if (prop === 'get') return () => undefined;
        return () => {};
      },
    },
  );
  return ctx;
}

try {
  apply(makeCtx());
  console.log('apply() completed');
  console.log('registrations:', calls.length);
  const unique = [...new Set(calls)];
  console.log('kinds:', unique.slice(0, 20).join(', '));
} catch (error) {
  console.log('APPLY FAILED:', error?.name, '-', error?.message);
  console.log((error?.stack ?? '').split('\n').slice(0, 6).join('\n'));
  process.exit(1);
}
