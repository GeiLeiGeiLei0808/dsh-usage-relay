/**
 * Append-only usage ledger for dsh-usage-relay.
 *
 * The file keeps the same row shape as the earlier shared history file, so
 * existing records and the Home Assistant entities built on them keep working
 * without migration.
 *
 * Location: $DSH_HOME/data/dsh-token-monitor/usage.jsonl
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Resolve the DSH home directory without depending on host packages. */
export function dshHome() {
  return process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh');
}

export function ledgerPath() {
  return join(dshHome(), 'data', 'dsh-token-monitor', 'usage.jsonl');
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Accept only rows that carry the fields the aggregates rely on. */
export function isValidRecord(row) {
  if (row === null || typeof row !== 'object') return false;
  return typeof row.sessionId === 'string'
    && isFiniteNumber(row.timestamp)
    && isFiniteNumber(row.cost)
    && isFiniteNumber(row.inputTokens)
    && isFiniteNumber(row.outputTokens)
    && isFiniteNumber(row.cacheReadTokens)
    && isFiniteNumber(row.cacheWriteTokens);
}

export class Ledger {
  constructor(file = ledgerPath()) {
    this.rows = [];
    this.seen = new Set();
    this.file = file;
    this.offset = 0;
    this.partial = '';
    this.load();
  }

  /** Parse rows out of a chunk of JSONL text. Returns how many were added. */
  consume(text) {
    let added = 0;
    let skipped = 0;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const row = JSON.parse(trimmed);
        // Duplicate source events must never be counted twice.
        if (this.isDuplicate(row)) continue;
        if (isValidRecord(row)) {
          this.rows.push(row);
          added++;
        } else skipped++;
      } catch {
        // A partially written trailing line is expected after a hard stop.
        skipped++;
      }
    }
    return { added, skipped };
  }

  /** Read existing rows; a missing file just means this is the first run. */
  load() {
    this.rows = [];
    this.seen = new Set();
    this.partial = '';
    this.offset = 0;
    if (!existsSync(this.file)) return;
    let text;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    const { skipped } = this.consume(text);
    this.offset = Buffer.byteLength(text, 'utf8');
    if (this.rows.length > 0) {
      console.log(`[dsh-usage-pulse] loaded ${this.rows.length} history rows${skipped > 0 ? `, skipped ${skipped}` : ''}`);
    }
  }

  /**
   * Pick up rows another writer appended since the last read.
   *
   * The shared history file is owned by the token-monitor plugin; this plugin
   * is only a reader. Loading it once at startup made every ledger-derived
   * sensor freeze at the plugin's boot snapshot — the numbers looked "stale"
   * until the next plugin restart. Reading incrementally keeps them live
   * without parsing the whole 30 MB file every publish.
   */
  sync() {
    let stat;
    try {
      stat = statSync(this.file);
    } catch {
      return 0;
    }
    if (stat.size === this.offset) return 0;
    if (stat.size < this.offset) {
      // The file was rewritten or trimmed: start over from its beginning.
      this.load();
      return this.rows.length;
    }
    const bytesToRead = stat.size - this.offset;
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let fd;
    try {
      fd = openSync(this.file, 'r');
      readSync(fd, buffer, 0, bytesToRead, this.offset);
    } catch {
      return 0;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    this.offset = stat.size;
    let text = this.partial + buffer.toString('utf8');
    const lastNewline = text.lastIndexOf('\n');
    if (lastNewline === -1) {
      this.partial = text;
      return 0;
    }
    this.partial = text.slice(lastNewline + 1);
    text = text.slice(0, lastNewline);
    const before = this.rows.length;
    this.consume(text);
    return this.rows.length - before;
  }

  isDuplicate(row) {
    if (row === null || typeof row !== 'object') return false;
    const seq = row.sourceEventSeq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) return false;
    const key = `${String(row.sessionId)}:${seq}`;
    if (this.seen.has(key)) return true;
    this.seen.add(key);
    return false;
  }

  /** Append one record. Returns false when it duplicates an existing event. */
  add(record) {
    if (this.isDuplicate(record)) return false;
    if (!isValidRecord(record)) return false;
    this.rows.push(record);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    } catch (error) {
      console.warn('[dsh-usage-pulse] ledger append failed:', error);
    }
    return true;
  }

  all() {
    return this.rows;
  }

  get size() {
    return this.rows.length;
  }
}

/** Beijing (Asia/Shanghai) calendar date key for a timestamp, e.g. 2026-12-06. */
export function beijingDateKey(timestamp) {
  const d = new Date(timestamp + 8 * 3600_000);
  return [
    d.getUTCFullYear(),
    String(d.getUTCMonth() + 1).padStart(2, '0'),
    String(d.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

/** Add an integer number of days to a YYYY-MM-DD key. */
export function addDays(key, days) {
  const [y, m, d] = key.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  return [
    shifted.getUTCFullYear(),
    String(shifted.getUTCMonth() + 1).padStart(2, '0'),
    String(shifted.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

/** Aggregate priced rows over one range. */
export function summarize(rows, range, now = Date.now()) {
  const to = beijingDateKey(now);
  const from = range === 'today' ? to : range === '7d' ? addDays(to, -6) : range === '30d' ? addDays(to, -29) : null;

  const selected = rows.filter(row => {
    if (row.timestamp > now) return false;
    // Rows saved as unpriced must not contribute money to the totals.
    if (row.billingStatus !== undefined && row.billingStatus !== 'priced') return false;
    const key = beijingDateKey(row.timestamp);
    return (from === null || key >= from) && key <= to;
  });

  const spend = selected.reduce((sum, row) => sum + row.cost, 0);
  const inputTokens = selected.reduce((sum, row) => sum + row.inputTokens, 0);
  const cacheWriteTokens = selected.reduce((sum, row) => sum + row.cacheWriteTokens, 0);
  const cacheHitTokens = selected.reduce((sum, row) => sum + row.cacheReadTokens, 0);
  const outputTokens = selected.reduce((sum, row) => sum + row.outputTokens, 0);
  const days = new Set(selected.map(row => beijingDateKey(row.timestamp)));

  return {
    range,
    from: selected.length === 0 ? null : from,
    to,
    spendCny: selected.length === 0 ? null : Number(spend.toFixed(6)),
    requestCount: selected.length,
    totalTokens: inputTokens + cacheWriteTokens + cacheHitTokens + outputTokens,
    cacheHitTokens,
    cacheHitRate: inputTokens + cacheHitTokens > 0 ? cacheHitTokens / (inputTokens + cacheHitTokens) : 0,
    activeDays: days.size,
  };
}
