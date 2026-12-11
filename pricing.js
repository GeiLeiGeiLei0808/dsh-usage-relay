/**
 * DeepSeek price calculation for dsh-usage-pulse.
 *
 * Every figure comes from DeepSeek's published per-million-token prices:
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 *
 * Peak windows are Beijing time on weekdays; weekends and statutory holidays
 * are billed at the off-peak rate for the whole day.
 */

/** Peak windows as [startHour, endHour) pairs in Beijing time. */
export const PEAK_WINDOWS = [[9, 12], [14, 18]];

/** Effective 2026-09-10 12:00 Beijing time (04:00 UTC). */
const FLASH_V41_START = Date.UTC(2026, 8, 10, 4, 0, 0);
/** Peak/off-peak pricing began 2026-08-17 00:00 Beijing time (16:00 UTC on the 16th). */
const PEAK_PRICING_START = Date.UTC(2026, 7, 16, 16, 0, 0);
/** Holidays joined the off-peak rate from 2026-09-25 Beijing time. */
const HOLIDAY_PRICING_START = Date.UTC(2026, 8, 24, 16, 0, 0);

const FLASH = {
  offPeak: { input: 1.0, cacheHit: 0.02, output: 4.0 },
  peak: { input: 2.0, cacheHit: 0.04, output: 8.0 },
};

const V4_PRO = {
  offPeak: { input: 4.5, cacheHit: 0.15, output: 13.5 },
  peak: { input: 9.0, cacheHit: 0.3, output: 27.0 },
};

/** Price table in effect now. */
const CURRENT = {
  'deepseek-flash': FLASH,
  'deepseek-v4-flash': FLASH,
  'deepseek-v4-flash-vision-exp': FLASH,
  'deepseek-v4-pro': V4_PRO,
};

/** Old flat prices, before peak/off-peak billing existed. */
const LEGACY = {
  'deepseek-flash': { offPeak: { input: 1.0, cacheHit: 0.02, output: 2.0 }, peak: { input: 1.0, cacheHit: 0.02, output: 2.0 } },
  'deepseek-v4-flash': { offPeak: { input: 1.0, cacheHit: 0.02, output: 2.0 }, peak: { input: 1.0, cacheHit: 0.02, output: 2.0 } },
  'deepseek-v4-flash-vision-exp': { offPeak: { input: 1.0, cacheHit: 0.02, output: 2.0 }, peak: { input: 1.0, cacheHit: 0.02, output: 2.0 } },
  'deepseek-v4-pro': { offPeak: { input: 3.0, cacheHit: 0.025, output: 6.0 }, peak: { input: 3.0, cacheHit: 0.025, output: 6.0 } },
};

/** Prices between 2026-08-17 and 2026-09-10 12:00 (before the V4.1 Flash cut). */
const PRE_V41 = {
  'deepseek-flash': { offPeak: { input: 1.5, cacheHit: 0.05, output: 4.5 }, peak: { input: 3, cacheHit: 0.1, output: 9 } },
  'deepseek-v4-flash': { offPeak: { input: 1.5, cacheHit: 0.05, output: 4.5 }, peak: { input: 3, cacheHit: 0.1, output: 9 } },
  'deepseek-v4-flash-vision-exp': { offPeak: { input: 1.5, cacheHit: 0.05, output: 4.5 }, peak: { input: 3, cacheHit: 0.1, output: 9 } },
  'deepseek-v4-pro': { offPeak: { input: 4.5, cacheHit: 0.15, output: 13.5 }, peak: { input: 9, cacheHit: 0.3, output: 27 } },
};

/**
 * Statutory holidays (Beijing dates) billed entirely at off-peak.
 * Extended as China publishes each year's calendar.
 */
const HOLIDAYS = new Set([
  '2026-09-25',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
  '2027-01-01',
]);

/** Pick the table that was in force at `timestamp`. */
function tableFor(timestamp) {
  if (timestamp < PEAK_PRICING_START) return LEGACY;
  if (timestamp < FLASH_V41_START) return PRE_V41;
  return CURRENT;
}

/** True when `timestamp` falls in a Beijing-time peak window. */
export function isPeak(timestamp) {
  const beijing = new Date(timestamp + 8 * 3600_000);
  const day = beijing.getUTCDay(); // 0 = Sunday
  if (day === 0 || day === 6) return false; // weekends are off-peak all day

  if (timestamp >= HOLIDAY_PRICING_START) {
    const key = [
      beijing.getUTCFullYear(),
      String(beijing.getUTCMonth() + 1).padStart(2, '0'),
      String(beijing.getUTCDate()).padStart(2, '0'),
    ].join('-');
    if (HOLIDAYS.has(key)) return false;
  }

  const hour = beijing.getUTCHours();
  return PEAK_WINDOWS.some(([start, end]) => hour >= start && hour < end);
}

/**
 * Price one model call. Returns undefined when the model has no known price,
 * so an unknown model is never silently billed at Flash rates.
 */
export function priceUsage(usage, provider, model, timestamp) {
  if (!/deepseek/i.test(provider)) return undefined;

  const prices = tableFor(timestamp)[model];
  if (prices === undefined) return undefined;

  const peak = isPeak(timestamp);
  const rate = peak ? prices.peak : prices.offPeak;
  const perMillion = (tokens, price) =>
    typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0 ? (tokens / 1_000_000) * price : 0;

  const costInput = perMillion(usage.inputTokens, rate.input);
  // Cache writes are billed like uncached input; DeepSeek reports them separately.
  const costCacheWrite = perMillion(usage.cacheWriteTokens, rate.input);
  const costCacheRead = perMillion(usage.cacheReadTokens, rate.cacheHit);
  const costOutput = perMillion(usage.outputTokens, rate.output);
  const cost = costInput + costCacheWrite + costCacheRead + costOutput;

  if (![costInput, costCacheRead, costCacheWrite, costOutput, cost].every(Number.isFinite)) return undefined;

  return {
    costInput,
    costCacheRead,
    costCacheWrite,
    costOutput,
    cost: Number(cost.toFixed(10)),
    peak,
    mode: peak ? 'peak' : 'offPeak',
  };
}
