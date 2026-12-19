/** Verify the ledger picks up rows appended by another writer. */
import { mkdtempSync, appendFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

const dir = mkdtempSync(join(tmpdir(), 'relay-ledger-'));
const file = join(dir, 'usage.jsonl');
const row = (seq, cost = 1) => JSON.stringify({
  sessionId: 'session-test', sourceEventSeq: seq, timestamp: Date.now(), cost,
  inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
});

try {
  writeFileSync(file, row(1) + '\n', 'utf8');
  const ledger = new Ledger(file);
  check('loads existing row at construction', ledger.size === 1, `size=${ledger.size}`);

  appendFileSync(file, row(2) + '\n', 'utf8');
  const added = ledger.sync();
  check('sync picks up an appended row', ledger.size === 2 && added === 1, `size=${ledger.size} added=${added}`);

  appendFileSync(file, row(2) + '\n', 'utf8');
  check('sync ignores a duplicated source event', ledger.sync() === 0 && ledger.size === 2);

  // A writer mid-line: hold the tail until the newline arrives.
  appendFileSync(file, row(3).slice(0, 10), 'utf8');
  check('partial trailing line is not parsed yet', ledger.sync() === 0 && ledger.size === 2);
  appendFileSync(file, row(3).slice(10) + '\n', 'utf8');
  check('completed trailing line is parsed', ledger.sync() === 1 && ledger.size === 3);

  // A rewritten (trimmed) file must be reloaded rather than read from offset.
  writeFileSync(file, row(9) + '\n', 'utf8');
  ledger.sync();
  check('rewritten file reloads', ledger.size === 1 && ledger.rows[0].sourceEventSeq === 9, `size=${ledger.size}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failed === 0 ? 'PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
