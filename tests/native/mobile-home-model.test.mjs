import assert from 'node:assert/strict';
import test from 'node:test';
import { groupAttention } from '../../mobile-app/src/models/companionModels.ts';
import { buildAllHostsList, buildHomeList, buildQuotaList, formatListTime, homeSessionTitle, matchesRow, pendingDetail } from '../../mobile-app/src/models/homeModel.ts';
import { MobileSessionStore } from '../../mobile-app/src/lib/mobileSessionStore.ts';

const session = (id, extra = {}) => ({
  id, toolId: 'codex', directory: `/srv/${id}`, state: 'ready', pending: [], timeline: [], seq: 1,
  info: { title: `Title ${id}`, updatedAt: null }, ...extra,
});
const item = (id, kind, extra = {}) => ({
  item_id: `${kind}:${id}`, kind, session_id: id, session_kind: 'acp', host_label: 'local', target_id: null,
  title: `Title ${id}`, project_name: 'p', tool_id: 'codex', summary: '', pending_count: 1, updated_at: 100, ...extra,
});
const build = (input) => buildHomeList({
  sessions: [], terminals: [], otherHosts: [], live: true, ...input, attention: groupAttention(input.attention ?? []),
});
const ids = (rows) => rows.map((row) => row.sessionId);

test('phone titles follow the rail, distinguish duplicates and ignore an incomplete beginning', () => {
  const common = { directory: '/srv/work', info: { title: 'Review · work' } };
  const user = text => ({ kind: 'message', role: 'user', text });
  const question = { info: { title: 'Codex' }, timeline: [
    { ...user('Ignore this'), subagent: 'nested' }, user('Review {{cliora-secret:synthetic}} status\nNext line'),
  ] };
  const list = build({
    sessions: [
      session('a', common), session('b', common), session('c', { ...common, customTitle: 'A' }),
      session('d', question), session('e', question), session('f', { archived: true, ...common, customTitle: 'Archive' }),
    ],
    terminals: [{ id: 'a', directory: '/srv/work', toolId: 'codex', running: true }],
    hasBeginning: id => id === 'd',
    otherHosts: [{ hostId: 'elsewhere', hostName: 'Other', item: item('a', 'approval') }],
  });
  assert.equal(homeSessionTitle(list, 'acp', 'a'), 'Review · #a');
  assert.equal(homeSessionTitle(list, 'acp', 'b'), 'Review · #b');
  assert.equal(homeSessionTitle(list, 'acp', 'c'), 'A');
  assert.equal(homeSessionTitle(list, 'acp', 'd'), 'Review status');
  assert.equal(homeSessionTitle(list, 'acp', 'e'), 'Codex');
  assert.equal(homeSessionTitle(list, 'acp', 'f'), 'Archive');
  assert.equal(homeSessionTitle(list, 'pty', 'a'), 'Codex');
});

test('a session is listed once, whatever reports it', () => {
  const list = build({
    sessions: [session('a', { state: 'waiting_permission', pending: ['1', '2'] }), session('b')],
    attention: [item('a', 'approval', { pending_count: 2 }), item('a', 'answer'), item('a', 'failure'), item('unlisted', 'answer')],
  });
  assert.deepEqual(ids(list.needsYou), ['a', 'unlisted']);
  assert.deepEqual(ids(list.recent), ['b']);
  assert.equal(list.needsYou[0].need, 'approval');
  assert.equal(list.needsYou[0].count, 3);
});

test('requests come before failures, this desktop before others, and the order ignores the input order', () => {
  const input = {
    sessions: ['d', 'c', 'b', 'a'].map((id) => session(id)),
    attention: [item('a', 'failure'), item('d', 'approval'), item('b', 'answer')],
    otherHosts: groupAttention([item('a', 'approval'), item('z', 'failure')])
      .map((entry) => ({ hostId: 'h2', hostName: 'Mac', item: entry })),
  };
  const order = (list) => list.needsYou.map((row) => `${row.otherHost?.hostId ?? ''}${row.sessionId}`);
  const expected = ['b', 'd', 'h2a', 'a', 'h2z'];
  assert.deepEqual(order(build(input)), expected);
  assert.deepEqual(order(build({ ...input, sessions: [...input.sessions].reverse(), attention: [...input.attention].reverse(), otherHosts: [...input.otherHosts].reverse() })), expected);
});

test('a muted session says so wherever it is listed: a terminal, another computer, a request before its session', () => {
  const muted = new Set(['pty', 'early', 'far']);
  const far = groupAttention([item('far', 'approval'), item('loud', 'approval')])
    .map((entry) => ({ hostId: 'h2', hostName: 'Mac', item: entry, muted }));
  const list = build({
    terminals: ['pty', 'other'].map((id) => ({ id, toolId: 'grok', directory: '/srv/x', running: true, startedAt: 1 })),
    attention: [item('early', 'answer')], otherHosts: far, muted,
  });
  assert.deepEqual([...list.needsYou, ...list.recent].filter((row) => row.muted).map((row) => row.sessionId).sort(),
    ['early', 'far', 'pty']);
});

test('recent: running first, ended last, then time; a session without a time uses what the phone saw', () => {
  const at = (iso) => ({ info: { title: 't', updatedAt: iso } });
  const list = build({
    sessions: [
      session('old', at('2026-01-01T00:00:00Z')), session('new', at('2026-01-03T00:00:00Z')),
      session('seen'), session('unknown'), session('ended', { state: 'closed', ...at('2026-01-04T00:00:00Z') }),
      session('busy', { state: 'running' }),
    ],
    terminals: [{ id: 'pty', toolId: 'grok', directory: '/srv/x', running: true, startedAt: Date.parse('2026-01-02T12:00:00Z') }],
    activity: { seen: Date.parse('2026-01-02T00:00:00Z') },
  });
  assert.deepEqual(ids(list.recent), ['busy', 'new', 'pty', 'seen', 'old', 'unknown', 'ended']);
  assert.equal(list.recent.find((row) => row.sessionId === 'seen').time, null);
});

test('a waiting row carries what a text read for it must be at least as new as', () => {
  const [far] = groupAttention([item('z', 'approval')]);
  const list = build({
    sessions: [session('a', { pending: ['1'], seq: 3 })], attention: [item('unlisted', 'answer')],
    versions: { a: 7 }, revision: 2, otherHosts: [{ hostId: 'h2', hostName: 'Mac', item: far, revision: 5 }],
  });
  assert.deepEqual(list.needsYou.map(({ sessionId, revision, seq }) => [sessionId, revision, seq]),
    [['a', 2, 7], ['unlisted', 2, 0], ['z', 5, 0]]);
});

test('an offline desktop asks for nothing, archived sessions leave the list unless they wait', () => {
  const sessions = [session('a', { state: 'waiting_permission', pending: ['1'] }), session('b', { archived: true }),
    session('c', { archived: true, pending: ['1'] })];
  const online = build({ sessions });
  assert.deepEqual([ids(online.needsYou), ids(online.archived)], [['a', 'c'], ['b']]);
  const offline = build({ sessions, live: false });
  assert.deepEqual([ids(offline.needsYou), ids(offline.recent), ids(offline.archived)], [[], ['a'], ['b', 'c']]);
});

test('a Prompt Secret is never a row that opens something', () => {
  const secret = { ...item('x', 'secret_desktop_only'), session_id: 'a', session_kind: 'secret_prompt', secret_aliases: ['KEY'], expires_at: 9 };
  const list = build({ sessions: [session('a')], attention: [secret] });
  assert.deepEqual(ids(list.needsYou), []);
  assert.deepEqual(list.secrets.map(({ aliases, expiresAt, hostName }) => ({ aliases, expiresAt, hostName })), [{ aliases: ['KEY'], expiresAt: 9, hostName: null }]);
  assert.ok(!('sessionId' in list.secrets[0]));
});

test('the waiting text is the command, path or question, and null when the snapshot lacks it', () => {
  const tool = (permission, extra = {}) => ({ kind: 'tool', title: 'Tool', rawInput: null, permission: { requestId: '1', ...permission }, ...extra });
  const detail = (entry) => pendingDetail({ pending: ['1'], timeline: [entry] });
  assert.equal(detail(tool({ subject: 'npm test\nmore' })), 'npm test');
  assert.equal(detail(tool({}, { rawInput: '{"command":["git","push"]}' })), 'git push');
  assert.equal(detail(tool({}, { rawInput: 'cut off {' })), 'Tool');
  assert.equal(detail(tool({ userQuestion: true, description: 'Which one?' })), 'Which one?');
  assert.equal(detail({ kind: 'access', requestId: '1', path: '/etc/x' }), '/etc/x');
  assert.equal(detail({ kind: 'elicitation', requestId: '1', message: 'Name?' }), 'Name?');
  assert.equal(pendingDetail({ pending: ['pending-summary-0'], timeline: [tool({ subject: 'old' })] }), null);
});

test('a time equal to the summary time is the desktop filling a gap', () => {
  const store = new MobileSessionStore();
  const summary = (seq, updated_at) => ({
    host_id: 'h', host_name: 'H', generated_at: 1000, attention: [], secret_notices: [], pty_sessions: [], pty_grids: [],
    unattached_remote_sessions: [],
    acp_sessions: [{ id: 's', tool_id: 'codex', directory: '/x', state: 'ready', title: 's', pending_count: 0, seq, updated_at }],
  });
  store.applyWorkbenchSummary('h', summary(1, 1000));
  assert.equal(store.getAcpSession('h', 's').info.updatedAt, null);
  assert.deepEqual(store.getAcpActivity('h'), {});
  store.applyWorkbenchSummary('h', summary(2, 1000));
  assert.ok(store.getAcpActivity('h').s > 0);
  assert.equal(store.getAcpVersions('h').s, 2);
  store.applyWorkbenchSummary('h', summary(3, 900));
  assert.equal(store.getAcpSession('h', 's').info.updatedAt, new Date(900_000).toISOString());
});

test('list times and search words', () => {
  const now = new Date(2026, 5, 10, 9, 5).getTime();
  const show = (...parts) => formatListTime(new Date(...parts).getTime(), now, 'zh', '昨天');
  assert.equal(show(2026, 5, 10, 8, 3), '08:03');
  assert.equal(show(2026, 5, 9, 23, 59), '昨天');
  assert.equal(show(2026, 0, 2), '1月2日');
  assert.match(show(2025, 0, 2), /2025/);
  assert.equal(formatListTime(null, now, 'zh', '昨天'), '');
  const [row] = build({ sessions: [session('atlas')] }).recent;
  assert.ok(matchesRow(row, ' ATLAS codex ', 'Codex CLI'));
  assert.ok(!matchesRow(row, 'atlas grok', 'Codex CLI'));
});

test('quota: failures, then what runs out, then the rest; unsupported CLIs are only named', () => {
  const quota = (name, percents) => ({ name, supported: true, status: 'ok', cache: { errors: [], success: { result: {
    metrics: percents.map((sourcePercent, id) => ({ id: `${id}`, label: `${id}`, sourcePercent, unlimited: false })) } } } });
  const list = buildQuotaList([
    quota('fine', [10, 40]), quota('low', [5, 80]), { name: 'none', supported: false }, quota('empty', [95]),
    { name: 'broken', supported: true, status: 'error', reason: 'Timeout' },
  ]);
  assert.deepEqual(list.attention.map((row) => row.item.name), ['broken', 'empty', 'low']);
  assert.deepEqual(list.attention.map((row) => row.usedPercent), [null, 95, 80]);
  assert.deepEqual(list.rest.map((row) => [row.item.name, row.tightest.id]), [['fine', '1']]);
  assert.deepEqual(list.unsupported, ['none']);
});

test('all computers: equal ids stay apart, order goes by activity, and each computer keeps its own state', () => {
  const at = (minute) => ({ info: { title: 'Same name', updatedAt: `2026-01-01T00:0${minute}:00Z` } });
  const base = { terminals: [], attention: [], live: true };
  const list = buildAllHostsList(
    { hostName: 'Studio', input: { ...base, otherHosts: [], sessions: [session('a', at(1)), session('b', at(3))], unread: new Set(['acp|a']) } },
    [
      { ...base, hostId: 'h2', hostName: 'Mac', sessions: [session('a', at(2)), session('w', { state: 'auth_required' })],
        attention: groupAttention([item('a2', 'approval'), item('s', 'secret_desktop_only')]) },
      { ...base, hostId: 'h3', hostName: 'Old', live: false, sessions: [session('a', { ...at(4), state: 'running' })] },
    ],
  );
  assert.deepEqual(list.recent.map((row) => [row.hostLabel, row.sessionId, row.unread, row.running, row.offline]), [
    ['Old', 'a', false, false, true], ['Studio', 'b', false, false, false],
    ['Mac', 'a', false, false, false], ['Studio', 'a', true, false, false],
  ]);
  const rows = [...list.recent, ...list.needsYou];
  assert.equal(new Set(rows.map((row) => row.key)).size, rows.length);
  assert.deepEqual(list.needsYou.map((row) => [row.otherHost.hostId, row.sessionId, row.need]),
    [['h2', 'a2', 'approval'], ['h2', 'w', 'auth']]);
  assert.equal(list.secrets[0].hostName, 'Mac');
  assert.equal(buildAllHostsList(null, []).recent.length, 0);
});
