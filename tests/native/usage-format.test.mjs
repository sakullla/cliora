import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformWithOxc } from 'vite';

const root = new URL('../../', import.meta.url);

async function moduleFrom(source, filename = 'module.ts') {
  const js = (await transformWithOxc(source, filename)).code;
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
}

const formatSource = readFileSync(new URL('src/features/records/usageFormat.ts', root), 'utf8')
  .replace("import i18n from '../../i18n';", "const i18n = { language: 'en', t: key => key === 'records.native.unknown' ? 'Unknown' : key };");
const { compactNativeValue, formatNativeValue, formatTotalTokens, usageDetail, usageSummary, periodValue, trendSeries } = await moduleFrom(formatSource, 'usageFormat.ts');

function lookup(bundle, key) {
  let node = bundle;
  for (const part of key.split('.')) node = node?.[part];
  return typeof node === 'string' ? node : key;
}

const tools = { tools: (await moduleFrom(readFileSync(new URL('src/i18n/locales/zh/tools.ts', root), 'utf8'), 'tools.ts')).default };
globalThis.__clioraUsageI18n = {
  language: 'zh',
  t(key, options) {
    const text = lookup(tools, key);
    return text.replace(/\{\{(\w+)\}\}/g, (_, name) => (options && options[name] != null ? String(options[name]) : ''));
  },
};
const displaySource = readFileSync(new URL('src/features/tools/usageDisplay.ts', root), 'utf8')
  .replace("import i18n from '../../i18n';", 'const i18n = globalThis.__clioraUsageI18n;');
const { quotaReadingStale, quotaPreview, quotaShortLabels, usageAmounts, usageLevel, usagePercent, usageReading, usageReset, usageResetShort, usageUnit, usageWindow } = await moduleFrom(displaySource, 'usageDisplay.ts');
const metric = { used: null, remaining: null, total: null, sourcePercent: null, unlimited: false, unit: { kind: 'credits' }, window: null };

test('quota summaries retain small balances and surface expired or unavailable limits', () => {
  const now = Date.parse('2026-03-01T12:00:00Z');
  const query = { config: { refreshIntervalSeconds: 300 } };
  const cache = { success: { measuredAt: '2026-03-01T11:00:00Z' } };
  assert.equal(quotaReadingStale(query, cache, now), false);
  assert.equal(quotaReadingStale(query, cache, now + 1000), true);
  assert.equal(quotaReadingStale(query, { success: {} }, now), true);
  assert.equal(quotaReadingStale({ config: { refreshIntervalSeconds: 3600 } }, cache, now + 1000), false);
  assert.equal(usagePercent({}), null);
  assert.equal(usagePercent({ sourcePercent: Number.NaN, remaining: 15, total: 100 }), 85);
  const expired = { ...metric, unlimited: true, expiresAt: new Date(now).toISOString() };
  assert.equal(usageLevel(expired, now, 20), 'expired');
  assert.equal(usageLevel(expired, now - 1, 20), 'normal');
  assert.equal(usageLevel({ ...expired, neverExpires: true }, now, 20), 'normal');
  const small = { ...metric, remaining: .001, total: 100 };
  assert.deepEqual(usageReading(small, true), { left: '剩余 <0.01 积分', used: '已用 >99.9%' });
  assert.equal(usageReading({ ...metric, sourcePercent: 100.012 }, true).used, '已用 >100%');
  const missing = { ...metric, missingReason: '无权限' };
  const over = { ...metric, remaining: -.001 };
  const all = [metric, missing, small, over, expired];
  assert.deepEqual(quotaPreview(all, now, 20), { primary: [small, over, expired], more: 2, alerts: 1 });
  assert.deepEqual(quotaShortLabels(['Plan · A', 'Plan · B']), ['A', 'B']);
  for (const items of [['Plan · A', 'Team · B'], ['Plan · A'], ['Plan · A', 'Plan · A'], ['Plan · ', 'Plan · B']]) {
    assert.deepEqual(quotaShortLabels(items), items);
  }
});

test("usage quota and token/cost formatters across locales", () => {
  // unknown token records stay distinct from known zero and partial known totals
  (() => {
  assert.equal(formatTotalTokens({ usageRecords: 2, unknownTokenRecords: 2, total: 0 }), 'Unknown');
  assert.equal(formatTotalTokens({ usageRecords: 2, unknownTokenRecords: 0, total: 0 }), '0');
  assert.equal(formatTotalTokens({ usageRecords: 2, unknownTokenRecords: 1, total: 50 }), '50+');
  })();

  // native fractions remain nonzero and unrelated units are not added
  (() => {
  assert.equal(formatNativeValue(0.000000001), '0.000000001');
  assert.equal(compactNativeValue(0.000000001), '0.000000001');
  assert.equal(compactNativeValue(3.14159265358), '3.142');
  assert.equal(compactNativeValue(12345.6), '12,346');
  const mixed = { usageRecords: 3, unknownTokenRecords: 3, total: 0, nativeUsage: [
    { unit: 'credits', value: 1.25, billable: false }, { unit: 'credits', value: 0.75, billable: true },
    { unit: 'work_units', value: 4, billable: null },
  ] };
  assert.equal(usageSummary(mixed), 'records.native.unitsCount');
  assert.equal(usageDetail(mixed), 'Unknown token · 2 Credits · 4 Work_units');
  assert.equal(usageSummary({ ...mixed, nativeUsage: mixed.nativeUsage.slice(0, 2) }), '2 Credits');
  assert.equal(usageSummary({ ...mixed, unknownTokenRecords: 1, total: 1500 }), '1.5K+');
  })();

  // missing, zero, overage and unlimited remain distinct
  (() => {
  assert.equal(usagePercent(metric), null);
  assert.equal(usagePercent({ ...metric, used: 0, total: 100 }), 0);
  assert.equal(usagePercent({ ...metric, remaining: -25, total: 100 }), 125);
  assert.equal(usagePercent({ ...metric, used: 200, total: 100 }), 200);
  assert.equal(usagePercent({ ...metric, total: 0, used: 0 }), null);
  assert.equal(usagePercent({ ...metric, unlimited: true }), null);
  assert.equal(usagePercent({ ...metric, sourcePercent: 37 }), 37);
  assert.equal(usageUnit({ ...metric, unit: { kind: 'custom', label: 'quota' } }), 'quota');
  })();

  // a reading says what is left and what is used together
  (() => {
  const usd = { ...metric, unit: { kind: 'currency', code: 'USD' } };
  assert.deepEqual(usageReading({ ...usd, used: 21.5567, remaining: 98.4433, total: 120 }, true), { left: '剩余 98.44 USD', used: '已用 18%' });
  // The details keep the exact numbers.
  assert.deepEqual(usageReading({ ...usd, used: 21.5567, remaining: 98.4433, total: 120 }), { left: '剩余 98.4433 USD', used: '已用 17.9639%' });
  // Only a share is known: what is left follows from it and never goes below zero.
  assert.deepEqual(usageReading({ ...metric, sourcePercent: 40 }), { left: '剩余 60%', used: '已用 40%' });
  assert.deepEqual(usageReading({ ...metric, sourcePercent: 104 }), { left: '剩余 0%', used: '已用 104%' });
  assert.deepEqual(usageReading({ ...metric, missingReason: '无账户权限' }), { left: '无账户权限', used: '比例未知' });
  assert.deepEqual(usageReading({ ...metric, unlimited: true, neverExpires: true }), { left: '无限额', used: '永不过期' });
  })();

  // the details list every known amount that the reading does not say already
  (() => {
  // Codex reports a personal spending limit this way: used and total, nothing about what is left.
  assert.deepEqual(usageAmounts({ ...metric, used: 620, total: 1000 }), ['已用 620 积分', '总量 1,000 积分']);
  assert.deepEqual(usageAmounts({ ...metric, used: 620, remaining: 380, total: 1000 }), ['已用 620 积分', '总量 1,000 积分']);
  // Without a total the used amount is the reading itself and is not repeated.
  assert.equal(usageReading({ ...metric, used: 620 }).left, '已用 620 积分');
  assert.deepEqual(usageAmounts({ ...metric, used: 620 }), []);
  assert.deepEqual(usageAmounts(metric), []);
  })();

  // expiry is never a reset and elapsed windows wait for fresh data
  (() => {
  const now = Date.parse('2026-10-02T12:00:00Z');
  assert.equal(usageReset({ ...metric, expiresAt: '2026-10-02T12:00:00Z' }, now), '');
  assert.match(usageReset({ ...metric, window: { recovery: 'rolling', resetsAt: '2026-10-02T11:00:00Z' } }, now), /滚动恢复时间已到，待刷新/);
  assert.match(usageReset({ ...metric, window: { recovery: 'fixed', resetsAt: '2026-10-02T14:00:00Z' } }, now), /^重置：2 小时后$/);
  })();

  // a row says a reset that is due in one word, and a week is not a number of hours
  (() => {
  const window = { recovery: 'fixed', durationSeconds: 604800, resetsAt: '2026-10-02T11:00:00Z' };
  assert.equal(usageResetShort({ window }, Date.parse('2026-10-02T12:00:00Z')), '待刷新');
  assert.equal(usageResetShort({ window: { ...window, resetsAt: null } }, 0), '');
  assert.equal(usageWindow({ window }), '7 天窗口');
  assert.equal(usageWindow({ window: { ...window, durationSeconds: 86400 } }), '24 小时窗口');
  assert.equal(usageWindow({ window: null }), '');
  })();

  // a window without a reset time never leaves a bare reset label
  (() => {
  for (const recovery of ['rolling', 'fixed', 'unknown']) {
    assert.equal(usageReset({ ...metric, window: { recovery, resetsAt: null } }, 0), '', recovery);
  }
  })();

  // exceeded, used up and nearly used up are different levels
  (() => {
  const level = (metric, lowPct = 10) => usageLevel({ unlimited: false, sourcePercent: null, used: null, remaining: null, total: null, ...metric }, 0, lowPct);
  assert.equal(level({ total: 120, remaining: -0.3612 }), 'over');
  assert.equal(level({ sourcePercent: 100.3 }), 'over');
  // A negative balance is exceeded whatever the supplier's own percentage says.
  assert.equal(level({ sourcePercent: 98, remaining: -1, total: 50 }), 'over');
  assert.equal(level({ sourcePercent: 100 }), 'spent');
  assert.equal(level({ total: 50, remaining: 0 }), 'spent');
  assert.equal(level({ sourcePercent: 90 }), 'near');
  assert.equal(level({ sourcePercent: 89.9 }), 'normal');
  // Low is what the user's threshold says; 0 turns it off.
  assert.equal(level({ sourcePercent: 85 }, 20), 'near');
  assert.equal(level({ sourcePercent: 79.9 }, 20), 'normal');
  assert.equal(level({ sourcePercent: 99 }, 0), 'normal');
  assert.equal(level({}), 'normal');
  assert.equal(level({ unlimited: true, remaining: -1 }), 'normal');
  })();
});


test('usage trends keep a missing price distinct from a quiet hour and weight the cache rate', () => {
  const base = { usageRecords: 1, requests: 1, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: null };
  const buckets = [
    { start: 1, totals: { ...base, input: 100, total: 100, cost: 2 } },
    { start: 2, totals: { ...base, cacheRead: 900, total: 900 } },
    { start: 3, totals: { ...base, usageRecords: 0 } },
    { start: 4, totals: { ...base, usageRecords: 0 } },
  ];
  const cost = trendSeries(buckets, 'cost', null, 3);
  assert.deepEqual(cost.values, [2, null, 0, 0]);
  assert.equal(cost.average, 1);
  assert.equal(cost.periods, 2);
  const cache = trendSeries(buckets, 'cacheRate', null, 3);
  assert.deepEqual(cache.values, [0, 1, null, null]);
  assert.equal(cache.average, .9);
  assert.equal(cache.peak, 1);
  assert.equal(trendSeries(buckets, 'tokens', 'input', 3).peak, 0);
  assert.equal(trendSeries(buckets, 'tokens', 'cacheRead', 3).peak, 1);
  assert.equal(periodValue({ ...base, unknownTokenRecords: 1 }, 'tokens'), null);
  assert.equal(periodValue({ ...base, requests: 0, unknownRequestRecords: 1 }, 'requests'), null);
  assert.equal(periodValue({ ...base, nativeUsage: [{ unit: 'credits', value: 12 }] }, 'native:credits'), 12);
  assert.equal(periodValue(base, 'native:credits'), null);
});
