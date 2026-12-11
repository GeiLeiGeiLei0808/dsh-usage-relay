/**
 * Concurrency and status tests for the pending interaction queue.
 *
 * Verifies the rules the user asked for:
 *   - entities show a Chinese status, never a per-request id,
 *   - the status returns to 空闲 once nothing waits,
 *   - several agents can ask at once: all are answerable, the oldest is shown.
 */
import { readFileSync } from 'node:fs';
import { PendingRegistry } from './pending.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');

// --- status vocabulary ----------------------------------------------------
check('idle status is 空闲', /const STATUS_IDLE = '空闲'/.test(source));
check('approval status is 需要权限', /const STATUS_APPROVAL = '需要权限'/.test(source));
check('question status is 需要回答', /const STATUS_QUESTION = '需要回答'/.test(source));
check('no raw id in pending state', !/pending\/state`,\s*head === undefined \? 'none'/.test(source));
check('pending state uses a status', /pending\/state`, head === undefined \? STATUS_IDLE/.test(source));

// --- queue ordering -------------------------------------------------------
const reg = new PendingRegistry();
const order = [];
reg.onChange = () => order.push(reg.size);

const first = reg.add('question', 'q-1', { options: ['A'], title: '对话一', message: '先问的' });
await new Promise(r => setTimeout(r, 20));
const second = reg.add('question', 'q-2', { options: ['B'], title: '对话二', message: '后问的' });

const oldest = () =>
  reg.list().filter(i => i.kind === 'question').sort((a, b) => a.addedAt - b.addedAt)[0];

check('two questions coexist', reg.size === 2, `size=${reg.size}`);
check('oldest is the first one', oldest().id === 'q-1', oldest().id);
check('oldest carries its own conversation', oldest().title === '对话一');
check('addedAt present', typeof reg.list()[0].addedAt === 'number');

// --- answering the shown one advances the queue --------------------------
check('answer oldest', reg.answer('q-1', 'A') === true);
await Promise.resolve();
check('oldest settles with its answer', (await first.promise) === 'A');
check('second still waiting', reg.size === 1);
check('next shown becomes q-2', oldest().id === 'q-2', oldest().id);

// --- answering the second clears everything ------------------------------
check('answer second', reg.answer('q-2', 'B') === true);
await Promise.resolve();
check('second settles', (await second.promise) === 'B');
check('nothing left (would publish 空闲)', reg.size === 0);

// --- parallel approval + question ---------------------------------------
const ap = reg.add('approval', 'a-1', { title: '对话三', message: '需要执行命令' });
await new Promise(r => setTimeout(r, 20));
const q3 = reg.add('question', 'q-3', { options: ['X'], title: '对话四', message: '请选择' });

const byKind = kind => reg.list().filter(i => i.kind === kind).sort((a, b) => a.addedAt - b.addedAt);
check('approval and question coexist', reg.size === 2);
check('approval head available', byKind('approval')[0]?.id === 'a-1');
check('question head available', byKind('question')[0]?.id === 'q-3');

// Answering the approval must NOT disturb the question.
reg.answer('a-1', 'allow');
await Promise.resolve();
check('approval settled', (await ap.promise) === 'allow');
check('question survived sibling answer', reg.size === 1);
check('remaining is the question', byKind('question')[0]?.id === 'q-3');

reg.answer('q-3', 'X');
await Promise.resolve();
check('question settled after approval', (await q3.promise) === 'X');
check('queue empty again', reg.size === 0);

// --- duplicate answer must not advance twice ----------------------------
const solo = reg.add('approval', 'a-2', { title: 't', message: 'm' });
reg.answer('a-2', 'allow');
const second0 = reg.answer('a-2', 'deny');
check('second answer refused', second0 === false);
await Promise.resolve();
check('first answer wins', (await solo.promise) === 'allow');

console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
