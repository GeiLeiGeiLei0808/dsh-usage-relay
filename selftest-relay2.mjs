/** Logic tests for the relay's MQTT codec, pending registry and settings. */
import { PendingRegistry, nextId } from './pending.js';
import { normalizeSettings, DEFAULTS, isEditableField } from './settings.js';

let failed = 0;
/** Sort object keys so comparison does not depend on property order. */
function stable(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stable);
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
}
function check(name, actual, expected) {
  const ok = JSON.stringify(stable(actual)) === JSON.stringify(stable(expected));
  if (!ok) {
    failed++;
    console.log(`FAIL ${name}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  } else console.log(`ok   ${name}`);
}

// --- settings ----------------------------------------------------------
check('defaults applied', normalizeSettings(undefined), DEFAULTS);
check('string preserved', normalizeSettings({ mqttHost: '10.0.0.1' }).mqttHost, '10.0.0.1');
check('port clamped high', normalizeSettings({ mqttPort: 99999 }).mqttPort, 65535);
check('port clamped low', normalizeSettings({ mqttPort: 0 }).mqttPort, 1);
check('interval clamped', normalizeSettings({ intervalSeconds: 1 }).intervalSeconds, 5);
check('boolean fallback', normalizeSettings({ reportApprovals: 'yes' }).reportApprovals, true);
check('explicit false kept', normalizeSettings({ reportApprovals: false }).reportApprovals, false);
check('unknown field ignored', normalizeSettings({ evil: 1 }).evil, undefined);
check('editable known', isEditableField('mqttPort'), true);
check('editable secret', isEditableField('mqttPassword'), false);
check('host trimmed', normalizeSettings({ mqttHost: '  a.b  ' }).mqttHost, 'a.b');

// --- pending registry --------------------------------------------------
const reg = new PendingRegistry();
let changed = 0;
reg.onChange = () => { changed++; };

let settledWith;
const entry = reg.add('approval', 'ap-1', { tool: 'bash', title: 'bash 需要授权' }, () => {});
entry.promise.then(v => { settledWith = v; });

check('registered', reg.size, 1);
check('listed', reg.list().map(i => i.id), ['ap-1']);
check('listed kind', reg.list()[0].kind, 'approval');
check('answer accepted', reg.answer('ap-1', 'allow'), true);
check('removed after answer', reg.size, 0);
check('second answer rejected', reg.answer('ap-1', 'deny'), false);

await Promise.resolve();
check('settled once', settledWith, 'allow');
check('onChange fired', changed >= 2, true);

// A second decision must not override the first.
let secondSettled;
const e2 = reg.add('question', 'q-1', { options: ['A', 'B'] }, () => {});
e2.promise.then(v => { secondSettled = v; });
reg.answer('q-1', 'A');
reg.answer('q-1', 'B');
await Promise.resolve();
check('first answer wins', secondSettled, 'A');

// cancel settles as cancelled and clears
let cancelled;
const e3 = reg.add('approval', 'ap-2', {}, () => {});
e3.promise.then(v => { cancelled = v; });
check('cancel accepted', reg.cancel('ap-2'), true);
await Promise.resolve();
check('cancel settled', cancelled, 'cancelled');
check('canceled entry gone', reg.size, 0);

// ids are unique
const ids = new Set();
for (let i = 0; i < 500; i++) ids.add(nextId('x'));
check('ids unique', ids.size, 500);
check('id is topic safe', /^[a-z]+-[0-9a-z]+-[0-9]+$/.test(nextId('ap')), true);

// --- mqtt codec --------------------------------------------------------
const { __testing } = await import('./mqtt.js').catch(() => ({ __testing: undefined }));
if (__testing) {
  const p = __testing.publishPacket('dsh_usage_relay/state', '{"a":1}', true);
  check('publish type 3 retain', p[0] >> 4, 3);
  check('publish retain bit', p[0] & 1, 1);
  const parsed = __testing.parsePublish(p.subarray(2));
  check('publish roundtrip topic', parsed.topic, 'dsh_usage_relay/state');
  check('publish roundtrip payload', parsed.payload, '{"a":1}');
  check('length single byte small', __testing.encodeLength(10).length, 1);
  check('length two bytes at 128', __testing.encodeLength(128).length, 2);
} else {
  console.log('skip mqtt codec (no test hooks exported)');
}

console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
