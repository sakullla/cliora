import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { mock } from 'node:test';
import { transformWithOxc } from 'vite';
import { alertPeriod, createQuotaAlertStore, PERIOD_DRIFT_MS, quotaMatters, readClosed, samePeriod } from '../../src/lib/quotaAlerts.ts';
import { translationResources } from '../../src/i18n/catalog.ts';

const NOW = Date.parse('2027-01-01T08:00:00Z');
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const low = (left, period = iso(NOW + 5 * HOUR), rest = {}) => ({
  key: `quota:low:q1:five:${period}`, kind: 'low_remaining', severity: left <= 5 ? 'critical' : 'warning',
  queryId: 'q1', toolId: null, title: '后端标题', detail: '后端说明', remainingPct: left, createdAt: NOW / 1000, ...rest,
});
const depletion = (period = iso(NOW + 5 * HOUR)) => ({ ...low(15, period), key: `quota:depletion:q1:five:${period}`, kind: 'depletion_risk', severity: 'warning' });
const memory = (initial = {}) => { const data = new Map(Object.entries(initial)); return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); } }; };
const read = (store, list, budgets = true) => store.finishRead(store.beginRead(), list, budgets);

function clock(t) {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  t.after(() => mock.timers.reset());
}

test('a key gives its limit and the end of its period', () => {
  assert.deepEqual(alertPeriod(low(15, '2027-01-01T13:00:00+00:00')), { id: 'quota:low:q1:five', end: Date.parse('2027-01-01T13:00:00Z') });
  assert.equal(alertPeriod(low(15, '2027-01-01')).end, Date.parse('2027-01-02T00:00:00Z'));
  assert.equal(alertPeriod({ key: 'budget:daily:2027-01-31', kind: 'daily_budget' }).end, new Date(2027, 1, 1).getTime());
  assert.equal(alertPeriod({ key: 'budget:monthly:2027-01', kind: 'monthly_budget' }).end, new Date(2027, 1, 1).getTime());
  assert.deepEqual(alertPeriod({ key: 'odd', kind: 'x' }), { id: 'odd', end: null });
  assert.deepEqual(alertPeriod(low(15, '2027-01-01Tnonsense')), { id: 'quota:low:q1:five:2027-01-01Tnonsense', end: null });
});

test('seconds of drift are the same period and the next five-hour window is not', () => {
  const at = (ms) => alertPeriod(low(15, iso(NOW + ms)));
  assert.ok(samePeriod(at(5 * HOUR), at(5 * HOUR + 3000)));
  assert.ok(samePeriod(at(5 * HOUR), at(5 * HOUR - PERIOD_DRIFT_MS)));
  assert.ok(!samePeriod(at(5 * HOUR), at(5 * HOUR + PERIOD_DRIFT_MS + 1)));
  assert.ok(!samePeriod(at(5 * HOUR), at(10 * HOUR)));
});

test('a closed alert stays closed through drift, a worse reading and a restart, until the next window', (t) => {
  clock(t);
  const storage = memory();
  const store = createQuotaAlertStore(() => storage);
  read(store, [low(15)]);
  store.close(store.matters()[0].alerts);
  assert.equal(store.matters().length, 0);
  read(store, [low(15, iso(NOW + 5 * HOUR + 2000))]);
  store.push(low(3, iso(NOW + 5 * HOUR - 1000)));
  assert.equal(store.matters().length, 0);

  const restarted = createQuotaAlertStore(() => storage);
  read(restarted, [low(3)]);
  assert.equal(restarted.matters().length, 0);
  assert.equal(restarted.announce(low(3)), false);

  mock.timers.setTime(NOW + 5 * HOUR + 60_000);
  read(restarted, [low(15, iso(NOW + 5 * HOUR + 2000))]);
  assert.equal(restarted.matters().length, 0, 'an old reading after the reset is no news');
  read(restarted, [low(12, iso(NOW + 10 * HOUR))]);
  assert.equal(restarted.matters().length, 1);
  assert.equal(restarted.announce(low(12, iso(NOW + 10 * HOUR))), true);
  assert.equal(restarted.announce(low(9, iso(NOW + 10 * HOUR + 1000))), false);

  mock.timers.setTime(NOW + 6 * HOUR);
  restarted.close([]);
  assert.deepEqual(JSON.parse(storage.data.get('cliora:quota-dismissed')), []);
});

test('an alert leaves by itself when its period ends', (t) => {
  clock(t);
  const store = createQuotaAlertStore(() => memory());
  let changes = 0;
  store.subscribe(() => { changes++; });
  read(store, [low(15)]);
  assert.equal(changes, 1);
  mock.timers.tick(5 * HOUR + 1);
  assert.equal(store.matters().length, 0);
  assert.equal(changes, 2);
});

test('one matter per limit, the most urgent first, and closing it leaves the others', (t) => {
  clock(t);
  const weekly = { ...low(4), key: `quota:low:q2:week:${iso(NOW + 72 * HOUR)}`, queryId: 'q2' };
  const budget = { key: 'budget:daily:2027-01-01', kind: 'daily_budget', severity: 'warning', title: '', detail: '', createdAt: 0 };
  assert.deepEqual(quotaMatters([budget, depletion(), low(15), weekly]).map(({ id, low: isLow, depletion: runsOut, alerts }) => [id, isLow, runsOut, alerts.length]),
    [['q2:week', true, false, 1], ['q1:five', true, true, 2], ['budget:daily', false, false, 1]]);

  const store = createQuotaAlertStore(() => memory());
  store.setPreferences({ enabled: true, lowPct: 20, dailyBudget: 10, monthlyBudget: null });
  read(store, [low(15), weekly]);
  const shown = store.matters()[1];
  assert.equal(shown.id, 'q1:five');
  // The second alert about the same limit arrived after the person saw the first one.
  store.push(depletion());
  store.close(shown.alerts);
  assert.deepEqual(store.matters().map((item) => [item.id, item.low]), [['q2:week', true], ['q1:five', false]]);
});

test('a push during a read wins, and a read without budgets keeps them', (t) => {
  clock(t);
  const store = createQuotaAlertStore(() => memory());
  store.setPreferences({ enabled: true, lowPct: 20, dailyBudget: 10, monthlyBudget: null });
  const budget = { key: `budget:daily:2027-01-01`, kind: 'daily_budget', severity: 'warning', title: '', detail: '', createdAt: 0 };
  const day = new Date(NOW);
  budget.key = `budget:daily:${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const since = store.beginRead();
  store.push(low(7));
  store.finishRead(since, [low(15), budget], true);
  assert.equal(store.matters()[0].remainingPct, 7);
  read(store, [], false);
  assert.deepEqual(store.matters().map((item) => item.kind), ['daily_budget']);
  read(store, []);
  assert.equal(store.matters().length, 0);
});

test('settings count before the next read', (t) => {
  clock(t);
  const store = createQuotaAlertStore(() => memory());
  read(store, [low(15)]);
  const base = { enabled: true, lowPct: 20, dailyBudget: null, monthlyBudget: null };
  for (const [change, count] of [[{ lowPct: 10 }, 0], [{}, 1], [{ enabled: false }, 0]]) {
    store.setPreferences({ ...base, ...change });
    assert.equal(store.matters().length, count);
  }
});

test('damaged, oversized or unavailable storage never fails', (t) => {
  clock(t);
  for (const text of [null, '', '{', '{}', '[null, 1, {"id":3}]', '[{"id":"a","end":"x","at":1}]']) assert.deepEqual(readClosed(text, NOW), []);
  const many = Array.from({ length: 500 }, (_, index) => ({ id: `k${index}`, end: NOW + HOUR, at: NOW }));
  assert.equal(readClosed(JSON.stringify(many), NOW).length, 200);
  assert.equal(readClosed(JSON.stringify(many), NOW + HOUR + PERIOD_DRIFT_MS + 1).length, 0);
  assert.equal(readClosed(JSON.stringify([{ id: 'odd', end: null, at: NOW - 32 * 24 * HOUR }]), NOW).length, 0);
  const denied = () => { throw new Error('denied'); };
  for (const storage of [denied, () => undefined, () => ({ getItem: denied, setItem: denied })]) {
    const store = createQuotaAlertStore(storage);
    read(store, [low(15)]);
    store.close(store.matters()[0].alerts);
    assert.equal(store.matters().length, 0);
  }
});

test('the words come from the data, in both languages, and never say 0% without a reading', async () => {
  const source = readFileSync(new URL('../../src/features/tools/usageDisplay.ts', import.meta.url), 'utf8')
    .replace("import i18n from '../../i18n';", 'const i18n = globalThis.__quotaI18n;');
  const words = (language) => ({
    language,
    t: (key, values = {}) => key.split('.').reduce((node, part) => node[part], translationResources[language].translation)
      .replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name])),
  });
  const js = (await transformWithOxc(source, 'usageDisplay.ts')).code;
  globalThis.__quotaI18n = { get language() { return this.now.language; }, now: words('zh'), t(...args) { return this.now.t(...args); } };
  const { quotaLeft, quotaMatterText, quotaState, quotaStateNote, quotaTightest, quotaTone } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  const metric = { id: 'five', label: '5 小时', sourcePercent: 85, used: null, remaining: null, total: null, unlimited: false, expiresAt: null, neverExpires: false, missingReason: null, unit: { kind: 'credits' }, window: { durationSeconds: 18000, resetsAt: iso(NOW + 2 * HOUR), recovery: 'fixed' } };
  const preferences = { enabled: true, lowPct: 20, dailyBudget: 10, monthlyBudget: null };
  const [matter] = quotaMatters([low(15, iso(NOW + 2 * HOUR)), depletion(iso(NOW + 2 * HOUR))]);
  const reading = { name: 'Plan', label: '5h', metric };
  assert.deepEqual(quotaMatterText(matter, reading, preferences, NOW), { title: 'Plan · 5h · 剩余 15%', detail: '按当前速度会在恢复前用完 · 重置：2 小时后' });
  // Before its reading is known the alert still says how much is left and when that ends.
  assert.deepEqual(quotaMatterText(matter, null, preferences, NOW), { title: '一项额度 · 剩余 15%', detail: '按当前速度会在恢复前用完 · 窗口结束：2 小时后' });
  const [undated] = quotaMatters([low(0.4, '2027-01-01')]);
  assert.deepEqual(quotaMatterText(undated, null, preferences, NOW), { title: '一项额度 · 剩余 <1%', detail: '来源未提供恢复时间' });
  const [daily] = quotaMatters([{ key: 'budget:daily:2027-01-01', kind: 'daily_budget', title: '后端标题', detail: '约 $12.50' }]);
  assert.deepEqual(quotaMatterText(daily, null, preferences, NOW), { title: '今日估算费用已达到预算上限', detail: '上限 $10.00 · 按本地记录估算' });

  const query = { config: { enabled: true, refreshIntervalSeconds: 300 } };
  const success = { measuredAt: iso(NOW - 60_000), result: { metrics: [metric], errors: [] } };
  const cache = { errors: [], authPaused: false, refreshing: false, success };
  const state = (change, now = NOW) => quotaState(query, change && { ...cache, ...change }, now);
  assert.equal(state({}), 'ok');
  assert.equal(state(undefined), 'none');
  assert.equal(state({ success: null }), 'none');
  assert.equal(state({ success: null, refreshing: true }), 'reading');
  assert.equal(state({ authPaused: true, errors: [{}] }), 'auth');
  assert.equal(state({ errors: [{}] }), 'failed');
  assert.equal(state({}, NOW + 2 * HOUR), 'expired');
  assert.equal(state({ success: { ...success, result: { metrics: [metric], errors: [{}] } } }), 'partial');
  const empty = { ...metric, sourcePercent: null };
  assert.equal(state({ success: { ...success, result: { metrics: [empty], errors: [] } } }), 'unknown');
  assert.equal(quotaState({ config: { enabled: false } }, cache, NOW), 'disabled');
  assert.match(quotaStateNote('failed', cache, NOW), /^额度查询失败 · 上次读数 \d\d:\d\d$/);
  assert.equal(quotaStateNote('none', undefined, NOW), '尚无额度数据');

  for (const missing of [null, empty]) assert.doesNotMatch(quotaLeft(missing, NOW), /0|%/);
  assert.equal(quotaLeft({ ...metric, sourcePercent: 100 }, NOW), '已用尽');
  assert.deepEqual([15, 5, 21].map((left) => quotaTone({ ...metric, sourcePercent: 100 - left }, NOW, 20)), ['warning', 'danger', 'ok']);
  const spent = { ...metric, id: 'week', sourcePercent: 97 };
  assert.equal(quotaTightest([metric, empty, spent], NOW, 20), spent);

  globalThis.__quotaI18n.now = words('en');
  const english = quotaMatterText(matter, reading, preferences, NOW);
  assert.deepEqual(english, { title: 'Plan · 5h · 15% left', detail: 'At the current rate it runs out before it recovers · Reset: in 2 hours' });
  assert.doesNotMatch(Object.values(quotaMatterText(daily, null, preferences, NOW)).join(), /\p{Script=Han}/u);
});
