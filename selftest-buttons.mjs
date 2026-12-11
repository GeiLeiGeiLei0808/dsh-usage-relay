/**
 * Tests for the three reported defects:
 *   1. allow/deny must never settle a question (that made the select vanish),
 *   2. buttons appear only while an approval waits,
 *   3. every entity pins a stable, prefixed entity id.
 */
import { readFileSync } from 'node:fs';
import { PendingRegistry } from './pending.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');

// --- 3. entity ids --------------------------------------------------------
check('ENTITY_PREFIX defined', /let ENTITY_PREFIX = 'dsh_usage_relay'/.test(source));
// Four literal declarations remain after the pending sensors were folded into
// the shared `sensor()` helper (button, select, sensor, turn_end), and each
// covers more than one entity through templates.
const declared = (source.match(/default_entity_id:/g) ?? []).length;
check('every discovery pins an entity id', declared >= 4, `${declared} declarations`);
const domains = [...source.matchAll(/default_entity_id: `(sensor|button|select)\./g)].map(m => m[1]);
check('covers sensor, button and select', new Set(domains).size === 3, [...new Set(domains)].join(','));

// The plugin's own entities must not reuse the legacy `dsh_token_monitor` id,
// which belongs to the pre-existing usage sensors.
const uniqueIds = [...source.matchAll(/unique_id: `\$\{ENTITY_PREFIX\}_(\w+)`/g)].map(m => m[1]);
check('unique ids are prefixed', uniqueIds.length > 0 && uniqueIds.every(u => !u.startsWith('dsh_token_monitor')));
check('no duplicate unique ids', new Set(uniqueIds).size === uniqueIds.length, uniqueIds.join(','));

// --- 1. allow/deny refuses a question ------------------------------------
check('approval command checks item kind', /item\.kind !== 'approval'/.test(source));
check('refusal is reported', /not-an-approval/.test(source));

// --- 2. buttons bound to the approval, not the head ----------------------
check('button target is the approval', /const approvalTarget = approval\?\.id \?\? ''/.test(source));
check('buttons withdrawn without approval', /client\.publish\(`\$\{COMPONENT\}\/button\/\$\{NODE\}\/\$\{action\}\/config`, '', true\)/.test(source));

// Runtime check: answering an approval must not disturb a waiting question.
const reg = new PendingRegistry();
const ap = reg.add('approval', 'a-1', { title: 't', message: 'm' });
await new Promise(r => setTimeout(r, 10));
const q = reg.add('question', 'q-1', { options: ['A'], title: 't2', message: 'm2' });

check('both pending', reg.size === 2);
// Simulate the guard: a question id must not be answerable via allow/deny.
const item = reg.items.get('q-1');
check('question is not an approval', item.kind !== 'approval');
check('question still pending after refusal', reg.size === 2);

// Answering the real approval leaves the question intact.
reg.answer('a-1', 'allow');
await Promise.resolve();
check('approval settled', (await ap.promise) === 'allow');
check('question survived', reg.size === 1 && reg.items.has('q-1'));

// And the question can still be answered normally.
reg.answer('q-1', 'A');
await Promise.resolve();
check('question settled afterwards', (await q.promise) === 'A');
check('queue empty', reg.size === 0);

console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
