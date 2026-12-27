import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  buildSubagentList,
  firstSentence,
  readableText,
  subagentAttention,
  subagentCurrentAction,
  subagentSummaryParts,
  subagentTitle,
} from '../../src/features/sessions/acp/subagentGroupModel.ts';

const sub = (id, item = {}, extra = {}) => ({
  kind: 'subagent', id, children: [], ...extra,
  item: { kind: 'subagent', id, sessionId: `s-${id}`, parent: null, title: null, description: null, state: 'running', stopReason: null, summary: '', capabilities: [], turnId: 't1', ...item },
});
const done = { state: 'completed', stopReason: 'end_turn' };
const options = { turnOpen: true, pending: new Set() };
const ids = (rows) => rows.map((row) => row.segment.id);
const action = (segment, extra = {}) => subagentCurrentAction(segment, { ...options, title: subagentTitle(segment), ...extra });

test('readableText never returns JSON: whole, nested, fenced, cut at either end, or after a sentence', () => {
  assert.equal(readableText('{"status":"completed","summary":"已补充测试"}'), '已补充测试');
  assert.equal(readableText('{"status":"failed","error":"构建失败"}'), '构建失败');
  assert.equal(readableText('{"result":{"message":"嵌套结果"}}'), '嵌套结果');
  assert.equal(readableText('{"summary":"{\\"message\\":\\"双层\\"}"}'), '双层');
  assert.equal(readableText('[{"type":"text","text":"数组文本"}]'), '数组文本');
  assert.equal(readableText('```json\n{"summary":"围栏内"}\n```'), '围栏内');
  assert.equal(readableText('{"status":"completed","summary":"开头完整，结尾被截'), '开头完整，结尾被截');
  assert.equal(readableText('... 前半句","status":"completed","evidence_refs":[]}'), '');
  assert.equal(readableText('... "x"],"summary":"尾部仍有说明","concerns":[]}'), '尾部仍有说明');
  assert.equal(readableText('检查完成。\n```json\n{"files":3}\n```'), '检查完成。');
  for (const raw of ['{"files":3,"ok":true}', '[1,2]', '{}', '{"files":[{"path":"a.ts"', '... "a.ts"],"ok":true}']) assert.equal(readableText(raw), '', raw);
});

test('readableText keeps ordinary text, brackets included', () => {
  for (const text of ['{ not json', '[WIP] 整理接口', '修复 foo[0] 的读取', '他说 "可以": 继续']) assert.equal(readableText(text), text);
  assert.equal(readableText('... 再串行重试一次'), '再串行重试一次');
  assert.equal(readableText(null), '');
});

test('titles fall back from name to role to the first sentence of the task, skipping generic names', () => {
  assert.equal(subagentTitle(sub('a', { title: '审计', role: 'worker', description: '检查。' })), '审计');
  assert.equal(subagentTitle(sub('a', { role: 'reviewer', description: '检查。' })), 'reviewer');
  assert.equal(subagentTitle(sub('a', { title: '子任务', description: '检查登录流程。然后写报告。' })), '检查登录流程');
  assert.equal(subagentTitle(sub('a', { title: 'Subagent' }, { dispatch: { id: 'd', text: '## 迁移数据库\n细节', summary: '迁移' } })), '迁移数据库');
  assert.equal(subagentTitle(sub('a', { description: '{"task":1}' })), '');
  assert.equal(firstSentence('Update v1.2 parser. Then test.'), 'Update v1.2 parser');
  assert.equal(firstSentence('很'.repeat(200)).length, 80);
});

test('a role shared by unnamed members is joined by the task, and the ordinal is the arrival order', () => {
  const { active } = buildSubagentList([
    sub('a', { role: 'worker', description: '改接口。' }), sub('b', { role: 'worker', description: '改样式。' }), sub('c', { role: 'reviewer' }), sub('d'),
  ], options);
  assert.deepEqual(active.map((row) => row.title), ['worker · 改接口', 'worker · 改样式', 'reviewer', '']);
  assert.equal(active[3].ordinal, 4);
});

test('order: waiting, failed, running, stopped, completed; arrival order within each', () => {
  const list = buildSubagentList([
    sub('done1', done), sub('run1'), sub('stop', { state: 'idle', stopReason: 'timeout' }), sub('cancel', { state: 'cancelled' }),
    sub('fail', { state: 'failed' }), sub('run2'), sub('ask', { state: 'requires_action' }), sub('done2', done),
  ], options);
  assert.deepEqual(ids(list.active), ['ask', 'fail', 'run1', 'run2', 'stop', 'cancel']);
  assert.deepEqual(ids(list.done), ['done1', 'done2']);
  assert.deepEqual(list.counts, { action: 1, failed: 1, running: 2, cancelled: 1, stopped: 1, done: 2 });
});

test('a parent is not completed while a descendant runs, waits or failed, and says which one', () => {
  const card = { kind: 'tool', id: 'p', status: 'pending', title: '部署', permission: { requestId: 'r1', options: [] } };
  const running = sub('run', done, { nestedSubagents: [sub('mid', done, { nestedSubagents: [sub('leaf', { title: '叶子' })] })] });
  const waiting = sub('wait', done, { nestedSubagents: [sub('child', { title: '审批' }, { children: [card] })] });
  const failed = sub('fail', done, { nestedSubagents: [sub('bad', { title: '坏了', state: 'failed' })] });
  const clean = sub('ok', done, { nestedSubagents: [sub('fine', done)] });
  const opts = { turnOpen: true, pending: new Set(['r1']) };
  const list = buildSubagentList([clean, running, failed, waiting], opts);
  assert.deepEqual(ids(list.active), ['wait', 'fail', 'run']);
  assert.deepEqual(ids(list.done), ['ok']);
  assert.deepEqual([waiting, failed, running].map((entry) => { const found = subagentAttention(entry, opts); return [found.segment.id, found.outcome]; }),
    [['child', 'action'], ['bad', 'failed'], ['leaf', 'running']]);
  assert.equal(subagentAttention(clean, opts), null);
  assert.equal(buildSubagentList([sub('own', {}, { children: [card] })], opts).active[0].outcome, 'action');
});

const places = (entries) => new Map(Object.entries(entries));

test('opened rows keep their group, but never inside the completed line once they need the reader', () => {
  const list = buildSubagentList([sub('a', done), sub('b')], options, { frozen: false, doneVisible: false, places: places({ a: 'running' }) });
  assert.deepEqual([ids(list.active), ids(list.done), list.counts.done], [['a', 'b'], [], 1]);
  for (const state of ['failed', 'requires_action', 'running']) {
    const moved = buildSubagentList([sub('b'), sub('ok', { state })], options, { frozen: false, doneVisible: true, places: places({ b: 'running', ok: 'done' }) });
    assert.deepEqual([ids(moved.active).includes('ok'), ids(moved.done)], [true, []], state);
  }
});

test('a list in use keeps every visible row in place and appends whatever turns up', () => {
  const shown = places({ b: 'running', c: 'running', ok1: 'done', ok2: 'done' });
  const members = (one, two) => [sub('new', { state: 'failed' }), sub('b', done), sub('c', { state: 'failed' }), sub('ok1', one), sub('ok2', two)];
  const folded = buildSubagentList(members(done, { state: 'failed' }), options, { frozen: true, doneVisible: false, places: shown });
  assert.deepEqual([ids(folded.active), ids(folded.done), ids(folded.late)], [['b', 'c'], ['ok1'], ['new', 'ok2']]);
  assert.deepEqual(folded.counts, { action: 0, failed: 3, running: 0, cancelled: 0, stopped: 0, done: 2 });

  // One more goes below the late rows already shown, whatever its arrival position.
  const next = buildSubagentList([sub('z'), ...members({ state: 'requires_action' }, { state: 'failed' })], options,
    { frozen: true, doneVisible: false, places: places({ b: 'running', c: 'running', ok1: 'done', ok2: 'late', new: 'late' }) });
  assert.deepEqual(ids(next.late), ['ok2', 'new', 'z', 'ok1']);

  // Completed rows that are listed are visible too, so they stay.
  const open = buildSubagentList(members(done, { state: 'failed' }), options, { frozen: true, doneVisible: true, places: shown });
  assert.deepEqual([ids(open.done), ids(open.late)], [['ok1', 'ok2'], ['new']]);
  // Out of use everything takes its own place again.
  const released = buildSubagentList(members(done, { state: 'failed' }), options);
  assert.deepEqual([ids(released.active), ids(released.done), released.late], [['new', 'c', 'ok2'], ['b', 'ok1'], []]);
});

test('the current action prefers live work, leaves unreadable results empty and never repeats the title', () => {
  const tool = { kind: 'tool', id: 't', status: 'in_progress', title: '运行 npm test' };
  assert.equal(action(sub('a', { title: 'A', summary: '旧进度' }, { children: [tool] })), '运行 npm test');
  assert.equal(action(sub('a', { title: 'A', ...done, summary: '全部通过' }, { children: [tool] })), '全部通过');
  assert.equal(action(sub('a', { title: 'A', ...done, summary: '{"files":3}', description: '任务说明' })), '');
  assert.equal(action(sub('a', { title: 'A', description: '任务说明' })), '任务说明');
  assert.equal(action(sub('a', { description: '检查登录流程。然后写报告。' })), '');
});

test('a result or tool that starts like the title is kept; only a repetition of it is dropped', () => {
  const tool = { kind: 'tool', id: 't', status: 'in_progress', title: 'Run tests in src/api' };
  assert.equal(action(sub('a', { title: '审计', ...done, summary: '审计发现 2 处越权访问' })), '审计发现 2 处越权访问');
  assert.equal(action(sub('a', { title: '检查登录流程', ...done, summary: '检查登录流程完成，发现 3 个问题' })), '检查登录流程完成，发现 3 个问题');
  assert.equal(action(sub('a', { title: 'Run tests' }, { children: [tool] })), 'Run tests in src/api');
  assert.equal(action(sub('a', { title: '检查登录流程', ...done, summary: '登录流程' })), '登录流程');
  assert.equal(action(sub('a', { title: '审计', description: '审计。检查越权访问。' })), '审计。检查越权访问。');
  assert.equal(action(sub('a', { title: 'Run  tests', ...done, summary: 'run tests.' })), '');
  assert.equal(action(sub('a', { description: '检查登录流程。', ...done, summary: '检查登录流程' })), '');
  assert.equal(action(sub('a', { role: 'worker', description: '改接口。再测试。' }), { title: 'worker · 改接口' }), '');
});

test('a summary keeps its original when the readable text leaves part of it out', () => {
  const raw = '{"summary":"已核对","concerns":["RAWNEEDLE"]}';
  assert.deepEqual(subagentSummaryParts(raw), { text: '已核对', raw });
  assert.deepEqual(subagentSummaryParts('{"files":3}'), { text: '', raw: '{"files":3}' });
  assert.deepEqual(subagentSummaryParts('完成。\n```json\n{"files":3}\n```'), { text: '完成。', raw: '完成。\n```json\n{"files":3}\n```' });
  for (const text of ['全部 **通过**\n第二行', '... 再串行重试一次', '{ not json', '']) assert.equal(subagentSummaryParts(text).raw, '', text);
});

test('parallel migrated subagents keep role+task titles, clean summaries and settle cleanly to done', () => {
  const members = [
    sub('subagent:conv-1', {
      sessionId: 'conv-1',
      referenceSessionId: 'conv-1',
      role: 'sakullla-worker',
      description: 'T1 移除 IDE 打开入口。',
      state: 'completed',
      summary: '已完成 T1 实现并通过验证',
    }),
    sub('subagent:conv-2', {
      sessionId: 'conv-2',
      referenceSessionId: 'conv-2',
      role: 'sakullla-worker',
      description: 'T2 精简工具页核心区。',
      state: 'running',
      summary: '',
    }),
    sub('subagent:conv-3', {
      sessionId: 'conv-3',
      referenceSessionId: 'conv-3',
      role: 'sakullla-worker',
      description: 'T3 精简资料库与设置页。',
      state: 'completed',
      summary: '{"status":"completed","summary":"已完成 T3 全部精简"}',
    }),
  ];
  const runningList = buildSubagentList(members, options);
  assert.deepEqual(ids(runningList.active), ['subagent:conv-2']);
  assert.deepEqual(ids(runningList.done), ['subagent:conv-1', 'subagent:conv-3']);
  assert.deepEqual(runningList.counts, { action: 0, failed: 0, running: 1, cancelled: 0, stopped: 0, done: 2 });
  assert.equal(runningList.active[0].title, 'sakullla-worker · T2 精简工具页核心区');
  assert.equal(action(runningList.active[0].segment, { title: runningList.active[0].title }), '');
  assert.equal(action(runningList.done[0].segment, { title: runningList.done[0].title }), '已完成 T1 实现并通过验证');
  assert.equal(action(runningList.done[1].segment, { title: runningList.done[1].title }), '已完成 T3 全部精简');

  const allSettled = buildSubagentList(
    members.map((entry) => (entry.id === 'subagent:conv-2'
      ? sub('subagent:conv-2', { ...entry.item, state: 'completed', summary: '已完成 T2 工具页精简' })
      : entry)),
    { turnOpen: false, pending: new Set() },
  );
  assert.equal(allSettled.active.length, 0);
  assert.equal(allSettled.done.length, 3);
  assert.deepEqual(allSettled.counts, { action: 0, failed: 0, running: 0, cancelled: 0, stopped: 0, done: 3 });
});

test('the model is shared: no React, no styles, no copy', () => {
  const source = readFileSync(new URL('../../src/features/sessions/acp/subagentGroupModel.ts', import.meta.url), 'utf8');
  assert.deepEqual([...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]).sort(), ['../../../types/acp', './acpView.ts', './timelineModel.ts']);
});
