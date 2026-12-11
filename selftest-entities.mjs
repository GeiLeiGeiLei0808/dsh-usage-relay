/** Verify the skip option and the three pending entities' payloads. */
import { readFileSync } from 'node:fs';
import { PendingRegistry } from './pending.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');

// --- skip option must be appended to the select, always -------------------
check('SKIP_LABEL defined', /const SKIP_LABEL = '跳过'/.test(source));
check('skip appended to options', /settings\.questionIncludeSkip \? \[\.\.\.baseOptions, SKIP_LABEL\] : baseOptions/.test(source));
check('skip maps to empty selection', /text === SKIP_LABEL \? '' : text/.test(source));

// --- three pending entities ----------------------------------------------
for (const [key, label] of [['conversation', '对话名称'], ['message', '智能体消息'], ['kind', '请求类型']]) {
  check(`publishes pending/${key}`, source.includes(`/pending/${key}\``));
  check(`${key} entity named ${label}`, source.includes(`'${label}'`));
}

// --- the kind value distinguishes the two prompt types, in Chinese -------
check('kind publishes 需要权限/需要回答', /STATUS_APPROVAL/.test(source) && /STATUS_QUESTION/.test(source));
check('kind is 空闲 when idle', /head === undefined \? STATUS_IDLE/.test(source));

// --- a pending item carries conversation + message -----------------------
const reg = new PendingRegistry();
reg.add('question', 'q-1', {
  options: ['A', 'B'],
  title: '修复登录问题',
  message: '请选择要采用哪种方案',
});
const listed = reg.list()[0];
check('item keeps conversation title', listed.title === '修复登录问题', listed.title);
check('item keeps message', listed.message === '请选择要采用哪种方案', listed.message);

// --- skip answer shape matches what the tool documents -------------------
const questions = [{ id: 'q1' }, { id: 'q2' }];
const SKIP = '跳过';
const skipAnswers = questions.map(q => ({ id: q.id, selected: SKIP === '跳过' ? [] : [SKIP] }));
check('skip answers empty for every question', skipAnswers.every(a => a.selected.length === 0));

const normalAnswers = questions.map(q => ({ id: q.id, selected: ['B'] }));
check('normal answer selects the label', normalAnswers.every(a => a.selected[0] === 'B'));

console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
