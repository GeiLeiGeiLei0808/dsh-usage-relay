/**
 * Append-only usage ledger for dsh-usage-pulse.
 *
 * The file keeps the same row shape as the ledger written by the earlier
 * dsh-damage-pulse plugin, so existing history, the Home Assistant bridge and
 * any earlier exports keep working without migration.
 *
 * Location: $DSH_HOME/data/dsh-token-monitor/usage.jsonl
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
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
    this.load();
  }

  /** Read existing rows; a missing file just means this is the first run. */
  load() {
    if (!existsSync(this.file)) return;
    let text;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    let skipped = 0;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const row = JSON.parse(trimmed);
        // Duplicate source events must never be counted twice.
        if (this.isDuplicate(row)) continue;
        if (isValidRecord(row)) this.rows.push(row);
        else skipped++;
      } catch {
        // A partially written trailing line is expected after a hard stop.
        skipped++;
      }
    }
    if (this.rows.length > 0) {
      console.log(`[dsh-usage-pulse] loaded ${this.rows.length} history rows${skipped > 0 ? `, skipped ${skipped}` : ''}`);
    }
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
