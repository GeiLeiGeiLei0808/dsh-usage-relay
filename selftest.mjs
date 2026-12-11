/** Correctness checks for dsh-usage-pulse pricing, runnable without a test runner. */
import { isPeak, priceUsage } from './pricing.js';
import { addDays, beijingDateKey, summarize } from './ledger.js';

let failures = 0;
function check(name, actual, expected) {
  const ok = typeof expected === 'number' && typeof actual === 'number'
    ? Math.abs(actual - expected) < 1e-9
    : actual === expected;
  if (!ok) {
    failures++;
    console.log(`FAIL ${name}: got ${actual}, expected ${expected}`);
  } else {
    console.log(`ok   ${name}`);
  }
}

/** Beijing wall-clock time -> UTC epoch ms. */
const bj = (y, mo, d, h, mi = 0) => Date.UTC(y, mo - 1, d, h - 8, mi);

// --- peak detection -----------------------------------------------------
check('weekday 10:00 is peak', isPeak(bj(2026, 12, 7, 10)), true);   // Monday
check('weekday 08:59 is off-peak', isPeak(bj(2026, 12, 7, 8, 59)), false);
check('weekday 12:00 is off-peak', isPeak(bj(2026, 12, 7, 12)), false);
check('weekday 15:00 is peak', isPeak(bj(2026, 12, 7, 15)), true);
check('weekday 18:00 is off-peak', isPeak(bj(2026, 12, 7, 18)), false);
check('weekday 23:00 is off-peak', isPeak(bj(2026, 12, 7, 23)), false);
check('saturday midday is off-peak', isPeak(bj(2026, 12, 5, 10)), false);
check('sunday midday is off-peak', isPeak(bj(2026, 12, 6, 15)), false);
check('holiday 2026-10-02 10:00 is off-peak', isPeak(bj(2026, 10, 2, 10)), false);

// --- pricing: off-peak weekday ------------------------------------------
// 1M uncached input + 1M cache hit + 1M output at off-peak Flash:
// 1.00 + 0.02 + 4.00 = 5.02 CNY
const offPeak = priceUsage(
  { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, outputTokens: 1_000_000 },
  'deepseek-account', 'deepseek-flash', bj(2026, 12, 7, 20),
);
check('off-peak total', offPeak.cost, 5.02);
check('off-peak mode', offPeak.mode, 'offPeak');
check('off-peak input', offPeak.costInput, 1.0);
check('off-peak cacheHit', offPeak.costCacheRead, 0.02);
check('off-peak output', offPeak.costOutput, 4.0);

// --- pricing: peak weekday ----------------------------------------------
// Peak Flash: 2.00 + 0.04 + 8.00 = 10.04
const peak = priceUsage(
  { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, outputTokens: 1_000_000 },
  'deepseek-account', 'deepseek-flash', bj(2026, 12, 7, 10),
);
check('peak total', peak.cost, 10.04);
check('peak mode', peak.mode, 'peak');

// --- pricing: V4 Pro is not billed at Flash rates -----------------------
const pro = priceUsage(
  { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
  'deepseek-account', 'deepseek-v4-pro', bj(2026, 12, 7, 20),
);
check('v4-pro off-peak input uses its own price', pro.costInput, 4.5);

// --- cache write is charged as uncached input ---------------------------
const write = priceUsage(
  { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000, outputTokens: 0 },
  'deepseek-account', 'deepseek-flash', bj(2026, 12, 7, 20),
);
check('cache write billed at input rate', write.costCacheWrite, 1.0);

// --- unknown models and providers are never guessed ---------------------
check('unknown model unpriced', priceUsage({ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }, 'deepseek-account', 'gpt-5.5', bj(2026, 12, 7, 20)), undefined);
check('non-deepseek provider unpriced', priceUsage({ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }, 'openai', 'deepseek-flash', bj(2026, 12, 7, 20)), undefined);

// --- historical table selection ----------------------------------------
const legacy = priceUsage(
  { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000 },
  'deepseek-account', 'deepseek-flash', Date.UTC(2026, 6, 1, 0, 0, 0),
);
check('legacy table output price', legacy.costOutput, 2.0);

// --- summaries ----------------------------------------------------------
check('beijing key', beijingDateKey(bj(2026, 12, 6, 23)), '2026-12-06');
check('beijing key across midnight', beijingDateKey(Date.UTC(2026, 11, 6, 16, 30)), '2026-12-07');
check('addDays across month', addDays('2026-12-01', -1), '2026-11-30');

const rows = [
  { sessionId: 'a', timestamp: bj(2026, 12, 7, 10), cost: 1.5, inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 0, billingStatus: 'priced' },
  { sessionId: 'a', timestamp: bj(2026, 12, 4, 10), cost: 2.0, inputTokens: 100, outputTokens: 50, cacheReadTokens: 100, cacheWriteTokens: 0, billingStatus: 'priced' },
  { sessionId: 'b', timestamp: bj(2026, 11, 1, 10), cost: 9.0, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, billingStatus: 'priced' },
  { sessionId: 'c', timestamp: bj(2026, 12, 7, 11), cost: 5.0, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, billingStatus: 'unpriced' },
];
const now = bj(2026, 12, 7, 23);
const today = summarize(rows, 'today', now);
check('today spend excludes other days', today.spendCny, 1.5);
check('today excludes unpriced rows', today.requestCount, 1);
check('today cache hit rate', Number(today.cacheHitRate.toFixed(4)), 0.9);

const week = summarize(rows, '7d', now);
check('7d spend', week.spendCny, 3.5);
check('7d requests', week.requestCount, 2);
check('7d active days', week.activeDays, 2);

const all = summarize(rows, 'all', now);
check('all spend', all.spendCny, 12.5);
check('all requests', all.requestCount, 3);

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
