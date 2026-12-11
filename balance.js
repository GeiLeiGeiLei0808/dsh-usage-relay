/**
 * DeepSeek account balance for dsh-usage-pulse.
 *
 * Uses the host's own `deepseekAccount` service when the profile has signed in
 * to a DeepSeek account, so no API key is needed. Everything here is optional:
 * a host without the service simply reports no balance.
 */

/** Project the host's wallet rows into one CNY (or USD) total. */
export function parseAccountBalance(raw) {
  if (raw === null || typeof raw !== 'object') return undefined;
  if (raw.status !== 'ready') return undefined;
  if (!Array.isArray(raw.value) || !Array.isArray(raw.bonusWallets)) return undefined;

  const totals = new Map();
  const groups = [[raw.value, 'toppedUpBalance'], [raw.bonusWallets, 'grantedBalance']];

  for (const [rows, field] of groups) {
    for (const row of rows) {
      if (row === null || typeof row !== 'object') return undefined;
      if (row.currency !== 'CNY' && row.currency !== 'USD') return undefined;
      if (typeof row.balance !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(row.balance)) return undefined;
      const total = totals.get(row.currency) ?? { toppedUpBalance: 0, grantedBalance: 0 };
      total[field] += Number(row.balance);
      totals.set(row.currency, total);
    }
  }

  // CNY takes precedence; currencies are never added together.
  const currency = totals.has('CNY') ? 'CNY' : 'USD';
  const total = totals.get(currency);
  if (total === undefined) return undefined;

  const totalBalance = Number((total.toppedUpBalance + total.grantedBalance).toFixed(8));
  if (!Number.isFinite(totalBalance)) return undefined;

  return {
    currency,
    toppedUpBalance: Number(total.toppedUpBalance.toFixed(8)),
    grantedBalance: Number(total.grantedBalance.toFixed(8)),
    totalBalance,
    isAvailable: totalBalance > 0,
  };
}

/** Client metadata the account service expects. */
export function accountClientMetadata() {
  return {
    version: '',
    locale: typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().locale : 'en',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  };
}

/**
 * Read the balance once, with a short cache so repeated UI polls do not hammer
 * the account service.
 */
export class BalanceReader {
  constructor(readBalance, cacheMs = 30_000, now = () => Date.now()) {
    this.readBalance = readBalance;
    this.cacheMs = cacheMs;
    this.now = now;
    this.cached = undefined;
    this.cachedAt = 0;
    this.pending = undefined;
  }

  /** Drop the cached reading so the next `get()` reads the account again. */
  invalidate() {
    this.cached = undefined;
    this.cachedAt = 0;
  }

  async get(force = false) {
    const fresh = this.cached !== undefined && this.now() - this.cachedAt < this.cacheMs;
    if (!force && fresh) return this.cached;
    if (this.pending !== undefined) return this.pending;

    this.pending = Promise.resolve()
      .then(() => this.readBalance())
      .then(parsed => {
        this.cached = parsed === undefined ? undefined : { ...parsed, updatedAt: this.now() };
        this.cachedAt = this.now();
        return this.cached;
      })
      .catch(() => this.cached) // keep the last good value on a transient failure
      .finally(() => {
        this.pending = undefined;
      });

    return this.pending;
  }
}
