/**
 * Regression: a registered item must NOT settle itself.
 *
 * The reported failure was the select flashing and vanishing ~1s after
 * appearing. Root cause: callers passed `choice => resolve(choice)` as the
 * `add()` executor, which runs eagerly — so the item settled immediately.
 */
import { PendingRegistry } from './pending.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

// --- an item with no executor must stay pending ---------------------------
const reg = new PendingRegistry();
let notified = 0;
reg.onChange = () => { notified++; };

const q = reg.add('question', 'q-1', { options: ['A', 'B', 'C'] });
check('registered', reg.size === 1);
check('onChange fired for the add', notified >= 1);

// Give any accidental self-settling plenty of time to show up.
await new Promise(r => setTimeout(r, 1500));
check('still pending after 1.5s (no self-settle)', reg.size === 1, `size=${reg.size}`);

// The promise must NOT have resolved.
let resolved = false;
q.promise.then(() => { resolved = true; });
await new Promise(r => setTimeout(r, 200));
check('promise still pending', resolved === false);

// --- answering settles exactly once --------------------------------------
check('answer accepted', reg.answer('q-1', 'B') === true);
check('removed after answer', reg.size === 0);
check('settled value', (await q.promise) === 'B');
check('second answer refused', reg.answer('q-1', 'A') === false);

// --- an eager executor would still self-settle; document the trap --------
const reg2 = new PendingRegistry();
let eager;
const bad = reg2.add('question', 'q-2', {}, settle => { eager = settle; });
check('executor receives settle synchronously', typeof eager === 'function');
eager('A');
check('eager settle removes the item', reg2.size === 0);
check('and settles the promise', (await bad.promise) === 'A');

// --- the real call sites no longer pass an eager executor ----------------
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
const addCalls = [...source.matchAll(/pending\.add\([^;]*?\);/gs)].map(m => m[0]);
const eagerCalls = addCalls.filter(call => /,\s*(\(\s*\)\s*=>|choice\s*=>)/.test(call));
check('no call site passes an eager executor', eagerCalls.length === 0,
  eagerCalls.length ? eagerCalls[0].slice(0, 90) : `${addCalls.length} call sites checked`);

console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
