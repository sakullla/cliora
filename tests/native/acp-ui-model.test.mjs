import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildSegments,
  findSubagentInTree,
  groupTimelineItems,
  isGroupableTool,
  finishedPlanLabel,
  locateTimelineAnchor,
  planProgress,
  resolveActivePlan,
} from '../../src/features/sessions/acp/timelineModel.ts';
import { changedFileSet } from '../../src/features/sessions/acp/changedFilesModel.ts';
import {
  evaluateConvergenceStep,
  evaluateScrollFollowTransition,
  visibleMessageText,
} from '../../src/features/sessions/acp/acpView.ts';
import { reduceStickyScroll } from '../../src/features/sessions/acp/useStickyScroll.ts';
import {
  buildNumberedDiffRows,
  buildSplitDiffRows,
  formatUnifiedPatch,
} from '../../src/lib/textDiff.ts';
import {
  addDiffComment,
  clearDiffComments,
  commentsToSend,
  formatDiffReviewComments,
  hasStaleReview,
  mergeReviewDraft,
  readDiffComments,
  reconcileDiffComments,
} from '../../src/features/sessions/acp/diffCommentsModel.ts';
import { diffHunkRanges, extractDiffHunks } from '../../src/features/sessions/acp/diffHunksModel.ts';
import {
  buildAskUserSteps,
  computeAskUserProgress,
  partitionActionDockItems,
  runBatchAskUserSubmit,
  validateAskUserSteps,
} from '../../src/features/sessions/acp/askUserModel.ts';
import {
  REWIND_REASON_KEYS,
  defaultRewindMode,
  rewindCodePart,
  rewindConversationPart,
  rewindOffered,
  rewindOptions,
  rewindPossible,
} from '../../src/features/sessions/acp/rewindModel.ts';
import {
  createAcpMediaStore,
  decodeMedia,
  mediaFailure,
  mediaFailureMessage,
} from '../../src/features/sessions/acp/acpMediaModel.ts';
import {
  estimateTextTokens,
  formatAcpRate,
} from '../../src/features/sessions/acp/acpRate.ts';
import { toolTitleText } from '../../src/features/sessions/acp/toolTitle.ts';
import {
  STEP_MEMORY,
  rememberStep,
  resetStepMemory,
  stepMemorySizes,
} from '../../src/features/sessions/acp/acpStepMemory.ts';
import {
  extractLatestAgentEditedPath,
  initialFollowModeState,
  pauseFollowMode,
  reduceFollowOnAgentEdit,
  resumeFollowMode,
} from '../../src/features/sessions/acp/followModeModel.ts';
import {
  formatLineReference,
  parseAgentCommitReply,
  shouldOpenWorkbenchPalette,
} from '../../src/features/sessions/acp/m1Models.ts';
import {
  DEFAULT_GRID_STATE,
  addPaneToGrid,
  closePaneFromGrid,
  openSessionsInGrid,
  resolveEffectiveGrid,
  setGridTopology,
} from '../../src/features/sessions/grid/workbenchGridModel.ts';
import { translationResources } from '../../src/i18n/catalog.ts';

const user = (id, text = 'prompt', turnId = 'turn-1') => ({
  kind: 'message', id, role: 'user', text, truncated: false, turnId, subagent: null,
});
const agent = (id, text = 'reply', turnId = 'turn-1') => ({
  kind: 'message', id, role: 'agent', text, truncated: false, turnId, subagent: null,
});
const thought = (id, text = 'thinking', turnId = 'turn-1') => ({
  kind: 'message', id, role: 'thought', text, truncated: false, turnId, subagent: null,
});
const tool = (id, extra = {}) => ({
  kind: 'tool', id: `tool:${id}`, callId: id, title: `Tool ${id}`, toolKind: 'read', status: 'completed',
  content: [], locations: [], rawInput: null, capabilities: [], turnId: 'turn-1', subagent: null, permission: null, ...extra,
});
const subagent = (id, sessionId, extra = {}) => ({
  kind: 'subagent', id, sessionId, parent: null, title: null, description: null,
  state: 'completed', stopReason: 'end_turn', summary: '', cwd: null, additionalDirectories: null,
  capabilities: [], plan: [], config: [], usage: null, turnId: 'turn-1', ...extra,
});

test('timelineModel groups lightweight tools, builds turn segments, and hides legacy image maps', () => {
  const t1 = tool('a');
  const t2 = tool('b', { toolKind: 'search' });
  const tDiff = tool('c', { toolKind: 'edit', content: [{ type: 'diff', path: 'a.ts', oldText: '1', newText: '2', truncated: false }] });
  assert.equal(isGroupableTool(t1), true);
  assert.equal(isGroupableTool(tDiff), false);

  const grouped = groupTimelineItems([t1, t2, tDiff]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].kind, 'toolGroup');
  assert.equal(grouped[0].items.length, 2);

  const segments = buildSegments([user('u1', 'Fix bug'), thought('th1'), t1, t2, agent('a1', 'Fixed')]);
  assert.ok(segments.some((s) => s.kind === 'process'));
  assert.ok(segments.some((s) => s.kind === 'item' && s.item.id === 'a1'));
  assert.equal(locateTimelineAnchor(segments, { key: 'a1', itemId: 'a1' }).index, 2);

  const legacyMap = 'Attached images: #1 [Image 2] · #2 [Image 3] (Image 3 · photo.jpg)';
  assert.equal(visibleMessageText({ role: 'user', text: `Compare [Image 2]\r\n\r\n${legacyMap}`, attachments: [{ type: 'image' }, { type: 'image' }] }), 'Compare [Image 2]');
  assert.equal(visibleMessageText({ role: 'agent', text: legacyMap, attachments: [{ type: 'image' }, { type: 'image' }] }), legacyMap);
});

test('timelineModel keeps subagents outside AcpProcess, nests parent trees, and selects only top-level active plans', () => {
  const timeline = [
    user('u1', 'Audit auth'),
    thought('th1'),
    tool('t1', { toolKind: 'search' }),
    subagent('sub:1', '1', { title: 'Auth explorer', state: 'completed' }),
    subagent('sub:2', '2', { title: 'Test auditor', state: 'running', stopReason: null }),
    subagent('sub:3', '3', { parent: '2', title: 'Nested leaf', state: 'running', stopReason: null }),
    { kind: 'plan', id: 'p-sub', subagent: '2', turnId: 'turn-1', entries: [{ content: 'sub plan', priority: 'low', status: 'pending' }] },
    { kind: 'plan', id: 'p-top', subagent: null, turnId: 'turn-1', entries: [{ content: 'top plan', priority: 'high', status: 'in_progress' }] },
    agent('a1', 'Consolidated audit.'),
  ];
  const segments = buildSegments(timeline, { turnOpen: true, unifiedProcess: true });
  const subGroup = segments.find((s) => s.kind === 'subagentGroup');
  assert.ok(subGroup, 'parallel subagents form a top-level subagentGroup');
  assert.ok(findSubagentInTree(subGroup.subagents, '3'), 'nested child subagent is attached under its parent');
  const activePlan = resolveActivePlan({ plan: [], timeline });
  assert.equal(activePlan?.entries[0]?.content, 'top plan');
});

test('sticky scroll follow transition and convergence keep pinned stream stable while respecting upward scroll', () => {
  const pinned = evaluateScrollFollowTransition({
    following: true,
    followHold: false,
    scrollTop: 0,
    scrollHeight: 5000,
    clientHeight: 800,
    prevTop: 4200,
    prevHeight: 5000,
    prevClientHeight: 800,
    userUp: false,
    userDown: false,
    scrollbarDrag: false,
    pinning: true,
  });
  assert.deepEqual(pinned, { atBottom: true, snapToBottom: true, clearFollowHold: true });

  const waitingRow = evaluateConvergenceStep({
    distance: 0,
    lastRowMounted: false,
    heightDelta: 0,
    stableFrames: 2,
    totalFrames: 4,
    streaming: true,
  });
  assert.deepEqual(waitingRow, { done: false, nextStable: 0 });
  const settledStep = evaluateConvergenceStep({
    distance: 0,
    lastRowMounted: true,
    heightDelta: 0,
    stableFrames: 2,
    totalFrames: 3,
    streaming: true,
  });
  assert.equal(settledStep.done, true);
});

test('diff review builds split/numbered diffs, unified patches, hunks, and re-anchors/invalidates comments', () => {
  const before = ['line 1', 'const value = 1;', 'tail 1'].join('\n');
  const after = ['line 1', 'const value = 2;', 'const extra = 3;', 'tail 1'].join('\n');
  const numbered = buildNumberedDiffRows(before, after, { context: 1 });
  assert.ok(numbered.rows.length > 0);
  const split = buildSplitDiffRows(numbered.rows);
  assert.ok(split.some((r) => r.kind === 'pair' && (r.left?.kind === 'delete' || r.right?.kind === 'insert')));
  const patch = formatUnifiedPatch('src/a.ts', before, after);
  assert.match(patch, /--- a\/src\/a\.ts/);
  assert.match(patch, /\+const value = 2;/);
  const hunks = extractDiffHunks(numbered.rows);
  assert.ok(hunks.length >= 1);
  assert.ok(diffHunkRanges(numbered.rows, hunks).length >= 1);

  const id = 'test-reanchor-consolidated';
  const target = { path: 'src/a.ts', side: 'new', line: 1, lineKind: 'add', codeExcerpt: 'return answer;', body: 'check' };
  addDiffComment(id, target);
  const firstDraft = formatDiffReviewComments(readDiffComments(id), '/demo');
  reconcileDiffComments(id, '/demo/src/a.ts', '/demo', target.codeExcerpt, 'first\r\nreturn answer;');
  assert.equal(readDiffComments(id)[0].line, 2);
  assert.equal(hasStaleReview(id, firstDraft, '/demo'), true);
  reconcileDiffComments(id, '/demo/src/a.ts', '/demo', target.codeExcerpt, 'return answer;\nreturn answer;');
  assert.equal(readDiffComments(id)[0].stale, true);
  assert.deepEqual(commentsToSend(readDiffComments(id)), []);
  clearDiffComments(id);

  const old = '## Diff Review (1 comment)\n先测试再提交';
  const shorter = '## Diff Review (1 comment)\n先测试';
  const draft = mergeReviewDraft(`前言\n\n${old}`, '仅验证', 'verify', old);
  assert.equal(mergeReviewDraft(draft, shorter, 'review', old), `前言\n\n${shorter}\n\n仅验证`);
});

test('askUserModel partitions action dock items, validates steps, and submits batch responses serially', async () => {
  const form = {
    kind: 'elicitation', id: 'el-1', requestId: 'req-el', mode: 'form', message: 'Pick env',
    requestedSchema: { type: 'object', properties: { env: { type: 'string', enum: ['dev', 'prod'] } }, required: ['env'] },
    toolCallId: null, elicitationId: null, url: null, site: null, detail: null, decision: 'pending', turnId: 't1', subagent: null,
  };
  const perm = tool('p1', { status: 'pending', permission: { requestId: 'req-p', turnId: 't1', options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] } });
  const partitioned = partitionActionDockItems([form, perm]);
  assert.equal(partitioned.askItems.length, 1);
  assert.equal(partitioned.approvalItems.length, 1);

  const steps = buildAskUserSteps([form]);
  assert.equal(steps.length, 1);
  assert.equal(validateAskUserSteps(steps, {}, {}).valid, false);
  const answers = { 'req-el': { env: 'prod' } };
  const valid = validateAskUserSteps(steps, answers, {});
  assert.equal(valid.valid, true);
  assert.equal(computeAskUserProgress(steps, steps[0].key, answers, {}).answered, 1);

  const submitted = [];
  const res = await runBatchAskUserSubmit(valid.plan, {
    isStillPending: () => true,
    respondElicitation: async (reqId, action, payload) => { submitted.push([reqId, action, payload]); },
    answerQuestion: async () => {},
  });
  assert.equal(res.succeeded, 1);
  assert.deepEqual(submitted, [['req-el', 'accept', { env: 'prod' }]]);
});

test('rewindModel enforces local-Git, checkpoint-window, fork-capability, and i18n refusal reasons', () => {
  const checkpoints = (turnIds) => ({ available: true, reason: null, items: turnIds.map((turnId) => ({ turnId, promptPreview: '', createdAtMs: 0, changedFiles: 0, paths: [] })) });
  const prompt = (extra = {}) => ({ id: 'm1', role: 'user', subagent: null, protocolBound: true, turnId: 'turn-1', ...extra });
  const matrix = ({ target = 'local', list = checkpoints(['turn-1']), fork = true, nativeSessionId = 'n1', message = prompt() } = {}) =>
    Object.fromEntries(rewindOptions(
      rewindCodePart({ turnId: message.turnId, target, checkpoints: list, loading: false }),
      rewindConversationPart({ fork, nativeSessionId, message }),
    ).map((o) => [o.mode, o.available ? true : o.reason]));

  assert.deepEqual(matrix(), { both: true, code: true, conversation: true });
  assert.deepEqual(matrix({ target: 'remote', list: null }), { both: 'remote', code: 'remote', conversation: true });
  assert.deepEqual(matrix({ list: checkpoints(['turn-2']) }), { both: 'outside_window', code: 'outside_window', conversation: true });
  assert.deepEqual(matrix({ fork: false }), { both: 'no_fork', code: true, conversation: 'no_fork' });
  assert.equal(defaultRewindMode(rewindOptions({ available: false, reason: 'remote' }, { available: true, reason: null })), 'conversation');
  assert.equal(rewindOffered(rewindCodePart({ turnId: 't1', target: 'remote', checkpoints: null, loading: false }), rewindConversationPart({ fork: false, nativeSessionId: 'n1', message: prompt() })), false);
  assert.equal(rewindPossible({ target: 'remote', fork: false, nativeSessionId: 'n1' }), false);

  for (const key of Object.values(REWIND_REASON_KEYS)) {
    const name = key.replace(/^sessions\./, '');
    assert.equal(typeof translationResources.zh.translation.sessions[name], 'string', `zh ${key}`);
    assert.equal(typeof translationResources.en.translation.sessions[name], 'string', `en ${key}`);
  }
});

test('toolTitle extracts apply_patch targets across shells/here-strings without misclassifying ordinary commands', () => {
  const words = {
    'sessions.acpPatchAdd': 'Add {{file}}', 'sessions.acpPatchUpdate': 'Edit {{file}}', 'sessions.acpPatchDelete': 'Delete {{file}}',
    'sessions.acpPatchMove': 'Rename {{file}}', 'sessions.acpPatchMixed': 'Change {{file}}', 'sessions.acpPatchMore': '{{title}} of {{total}}',
  };
  const t = (key, options = {}) => words[key].replace(/\{\{(\w+)\}\}/g, (_, n) => String(options[n]));
  const patch = (...lines) => ["apply_patch <<'PATCH'", '*** Begin Patch', ...lines, '*** End Patch', 'PATCH'].join('\n');
  const line = (title, extra = {}) => toolTitleText({ callId: 'c1', title, content: [], ...extra }, t);

  assert.equal(line(patch('*** Add File: src/new.ts', '+a')), 'Add new.ts');
  assert.equal(line(patch('*** Update File: src/a.ts', '*** Move to: src/b.ts', '-a', '+b')), 'Rename b.ts');
  assert.equal(line(`set -e\ncd "/my dir"\n@'\n*** Begin Patch\n*** Update File: src/a.ts\n-a\n+b\n*** End Patch\n'@ | apply_patch`), 'Edit a.ts');
  assert.equal(line("rg '\\*\\*\\* Begin Patch' docs"), "rg '\\*\\*\\* Begin Patch' docs");
});

test('acpMediaModel caches blob reads once per session and maps failure reasons; acpRate stays pure and linear', async () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  assert.equal(mediaFailure(null).code, 'missing');
  assert.equal(mediaFailure({ id: 'm1', available: false, reason: 'oversize' }).code, 'oversize');
  assert.ok(mediaFailureMessage({ code: 'oversize' }).key.startsWith('sessions.acpImage'));
  assert.equal(decodeMedia('not-valid-base64!!!'), null);

  let reads = 0;
  const revoked = [];
  const store = createAcpMediaStore(
    async () => { reads += 1; return { mimeType: 'image/png', dataBase64: PNG }; },
    { create: () => `blob:fixture/${reads}`, revoke: (u) => revoked.push(u) },
  );
  store.request('s1', 'm1');
  store.request('s1', 'm1');
  for (let i = 0; i < 30 && store.read('s1', 'm1')?.status === 'loading'; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(reads, 1);
  assert.equal(store.read('s1', 'm1')?.status, 'ready');
  store.release('s1');
  assert.equal(revoked.length, 1);

  const rateSource = readFileSync(new URL('../../src/features/sessions/acp/acpRate.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.doesNotMatch(rateSource, /from\s+['"](?:react|react-dom|@tauri-apps\/)/);
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('你好世界'), 3);
  assert.equal(formatAcpRate(4.26), '4.3');
  assert.equal(formatAcpRate(0), '');
});

test('acpStepMemory bounds running/completed timers and followMode/m1Models track edits and palette rules', () => {
  resetStepMemory();
  assert.equal(rememberStep('a1:t1', 'in_progress', 1000), 0);
  assert.equal(rememberStep('a1:t1', 'completed', 4500), 3500);
  for (let i = 0; i < STEP_MEMORY + 10; i += 1) rememberStep(`a1:s${i}`, 'in_progress', 0);
  assert.equal(stepMemorySizes().starts, STEP_MEMORY);
  resetStepMemory();

  const diffTool = (id, path) => tool(id, { toolKind: 'edit', content: [{ type: 'diff', path, oldText: 'a\n', newText: 'b\n', truncated: false, change: 'modify', oldPath: null, isBinary: false, partial: false }] });
  let follow = initialFollowModeState(true);
  let step = reduceFollowOnAgentEdit(follow, extractLatestAgentEditedPath([diffTool('1', 'src/a.ts')]));
  assert.equal(step.autoSwitchTo, 'src/a.ts');
  follow = pauseFollowMode(step.state);
  step = reduceFollowOnAgentEdit(follow, extractLatestAgentEditedPath([diffTool('1', 'src/a.ts'), diffTool('2', 'src/b.ts')]));
  assert.equal(step.autoSwitchTo, null);
  assert.equal(step.state.pendingLatestPath, 'src/b.ts');
  assert.equal(resumeFollowMode(step.state, extractLatestAgentEditedPath([diffTool('1', 'src/a.ts'), diffTool('2', 'src/b.ts')])).jumpTo, 'src/b.ts');

  assert.equal(formatLineReference('src\\nested\\file.rs', 25, 12), '@src/nested/file.rs:L12-L25');
  const parsed = parseAgentCommitReply('```text\nfeat: add env library\n\nSupport hybrid secrets.\n```');
  assert.equal(parsed?.title, 'feat: add env library');
  assert.equal(shouldOpenWorkbenchPalette({ key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false }, { mac: true, terminalFocused: true, modalOpen: false }), true);
  assert.equal(shouldOpenWorkbenchPalette({ key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, repeat: false }, { mac: false, terminalFocused: true, modalOpen: false }), false);
});

test('workbenchGridModel handles 2-4 pane topologies and collapses cleanly at 720px without losing saved layout', () => {
  const sessions = ['s1', 's2', 's3', 's4'];
  const g2v = setGridTopology(DEFAULT_GRID_STATE, '2v', 's1', sessions);
  assert.deepEqual(g2v.panes, ['s1', 's2']);
  const g3m = addPaneToGrid(g2v, 's3', 's1');
  assert.equal(g3m.topology, '3m');
  const closed = closePaneFromGrid(setGridTopology(g3m, '4g', 's1', sessions), 's2', 's2');
  assert.equal(closed.nextFocusedId, 's3');

  const saved = openSessionsInGrid(sessions, '4c');
  assert.equal(resolveEffectiveGrid(saved, { stageWidth: 1440, focusedSessionId: 's3', availableSessionIds: sessions }).effectiveTopology, '4c');
  assert.equal(resolveEffectiveGrid(saved, { stageWidth: 1080, focusedSessionId: 's3', availableSessionIds: sessions }).effectiveTopology, '4g');
  const narrow = resolveEffectiveGrid(saved, { stageWidth: 720, focusedSessionId: 's3', availableSessionIds: sessions });
  assert.equal(narrow.effectiveTopology, '1');
  assert.deepEqual(narrow.visiblePanes, ['s3']);
});

test('a plan is finished only when every step was completed or skipped', () => {
  const steps = (...statuses) => statuses.map((status) => ({ content: status, priority: 'medium', status }));
  assert.equal(planProgress(steps('completed', 'skipped', 'done')).finished, true);
  for (const open of ['pending', 'in_progress', 'failed']) assert.equal(planProgress(steps('completed', open)).finished, false, open);
  assert.equal(planProgress([]).finished, false);
  assert.equal(finishedPlanLabel({ timeline: [], plan: steps('completed', 'skipped') }), '1/2');
  assert.equal(finishedPlanLabel({ timeline: [], plan: steps('completed', 'failed') }), undefined);
  // Prose without steps cannot say it is finished, so it stays in view.
  assert.equal(finishedPlanLabel({ timeline: [{ kind: 'plan', id: 'p', planId: 'p', entries: [], markdown: '# 计划', subagent: null }], plan: [] }), undefined);
});

test('changed files compare as one set, whatever way each source writes the path', () => {
  const set = (...paths) => changedFileSet('C:/work', paths.map((path) => ({ path })));
  assert.deepEqual(set('C:/work/src/a.ts', 'src/b.ts'), set('src\\b.ts', 'src/a.ts', 'C:/work/src/a.ts'));
  assert.equal(set('src/a.ts', 'C:/work/src/a.ts').count, 1);
  assert.notEqual(set('src/a.ts').key, set('src/b.ts').key);
});
