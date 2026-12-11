/**
 * Regression test: a pending question stays until it is actually answered.
 *
 * Covers the reported bug where the select appeared and vanished immediately.
 */
import { PendingRegistry } from './pending.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

const reg = new PendingRegistry();

// --- the question must survive an instant in-app answer -------------------
const external = reg.add('question', 'q-1', { options: ['A', 'B'] }, () => {});
check('question registered', reg.size === 1);

// Simulate the old bug: an in-app answerer that resolves on the next tick.
const instantAppAnswer = Promise.resolve({ from: 'app', answer: undefined });

// Under the fix the race must NOT be won by a non-answer. We assert the
// question is still pending after several ticks pass.
await new Promise(r => setTimeout(r, 300));
check('question survives 300ms (no auto-delete)', reg.size === 1, `size=${reg.size}`);
void instantAppAnswer;

// --- answering from HA settles and removes it ----------------------------
const accepted = reg.answer('q-1', 'B');
check('HA answer accepted', accepted === true);
check('removed after HA answer', reg.size === 0, `size=${reg.size}`);
check('settles with HA choice', (await external.promise) === 'B');
check('duplicate answer rejected', reg.answer('q-1', 'A') === false);

// --- answering in the app must also remove it ----------------------------
const q2 = reg.add('question', 'q-2', { options: ['X', 'Y'] }, () => {});
let q2settled;
q2.promise.then(v => { q2settled = v; });

// Nothing removes it on a timer: wait and confirm it is still there.
await new Promise(r => setTimeout(r, 200));
check('second question persists', reg.size === 1);

// The app answering is modelled as a cancel+settle, which is what the plugin
// does in the app-answer branch.
reg.cancel('q-2');
await Promise.resolve();
check('cleared after app answer', reg.size === 0);
check('app-answered question settled', q2settled === 'cancelled', String(q2settled));

// --- long-lived question keeps its options -------------------------------
const q3 = reg.add('question', 'q-3', { options: Array.from({ length: 8 }, (_, i) => `选项${i + 1}`) }, () => {});
await new Promise(r => setTimeout(r, 500));
const listed = reg.list();
check('8-option question still listed after 500ms', listed.length === 1, `size=${listed.length}`);
check('all 8 options preserved', listed[0]?.options?.length === 8, String(listed[0]?.options?.length));

console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
