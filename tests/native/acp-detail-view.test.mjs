import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  DETAIL_FOLD_PREFIXES,
  acpDetailEpoch,
  isAcpDetailChord,
  onBeforeAcpDetailChange,
  readAcpDetail,
  setAcpDetail,
  subscribeAcpDetail,
  toggleAcpDetail,
} from '../../src/features/sessions/acp/acpDetailContext.ts';
import { clearAcpRenderCache, readViewMemory, writeViewMemory } from '../../src/features/sessions/acp/acpRenderCache.ts';
import { buildSegments } from '../../src/features/sessions/acp/timelineModel.ts';
import { buildSessionRowMenu, buildStageMoreMenu, flattenMenuActions } from '../../src/features/sessions/workbenchMenuModel.ts';
import {
  ACP_DIFF_KEPT_MAX_PER_SESSION,
  ACP_DIFF_KEPT_STORAGE_KEY,
  clearDiffKept,
  isDiffHunkKept,
  keepDiffHunks,
  keptHunkHashes,
  reloadDiffKeptFromStorage,
  remapDiffKept,
} from '../../src/features/sessions/acp/diffKeptModel.ts';
import {
  addDiffComment,
  clearDiffComments,
  readDiffComments,
  reloadDiffCommentsFromStorage,
  remapDiffComments,
} from '../../src/features/sessions/acp/diffCommentsModel.ts';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('the detail switch clears exactly the fold-memory prefixes and bumps the epoch', () => {
  const id = 'detail-prefixes';
  clearAcpRenderCache(id);
  const folds = ['card:c1', 'step:s1', 'thought:m1', 'tool-group:tool-group:c1', 'process:process:m2', 'window:process:process:m2', 'subagent:sa1'];
  const kept = ['user-fold:u1', 'code-fold:abc', 'filter:process:m2', 'files:process:m2', 'auto:n1', 'msg-fold:m3'];
  for (const key of [...folds, ...kept]) writeViewMemory(id, key, true);

  const order = [];
  const offBefore = onBeforeAcpDetailChange(id, () => {
    // Runs while the old choices are still there (the timeline reads its anchor then).
    order.push(`before:${readViewMemory(id, 'card:c1')}`);
  });
  const offAfter = subscribeAcpDetail(id, () => order.push(`after:${readAcpDetail(id)}`));

  assert.equal(readAcpDetail(id), false);
  assert.equal(acpDetailEpoch(id), 0);
  assert.equal(setAcpDetail(id, true), true);
  assert.deepEqual(order, ['before:true', 'after:true']);
  assert.equal(readAcpDetail(id), true);
  assert.equal(acpDetailEpoch(id), 1);
  for (const key of folds) assert.equal(readViewMemory(id, key), undefined, `${key} should be forgotten`);
  for (const key of kept) assert.equal(readViewMemory(id, key), true, `${key} should stay`);

  // No change, no reset: a choice made under the switch survives setting the same value.
  writeViewMemory(id, 'card:c1', false);
  assert.equal(setAcpDetail(id, true), false);
  assert.equal(readViewMemory(id, 'card:c1'), false);
  assert.equal(acpDetailEpoch(id), 1);

  assert.equal(toggleAcpDetail(id), false);
  assert.equal(readViewMemory(id, 'card:c1'), undefined);
  assert.equal(acpDetailEpoch(id), 2);

  offBefore();
  offAfter();
  assert.equal(setAcpDetail('', true), false);

  // Closing the conversation drops the switch with the rest of its view memory.
  setAcpDetail(id, true);
  clearAcpRenderCache(id);
  assert.equal(readAcpDetail(id), false);
  assert.equal(acpDetailEpoch(id), 0);
});

test('every fold the switch resets uses a key under DETAIL_FOLD_PREFIXES', () => {
  const sources = {
    card: read('src/features/sessions/acp/AcpToolCard.tsx'),
    step: read('src/features/sessions/acp/AcpStep.tsx'),
    thought: read('src/features/sessions/acp/AcpMessage.tsx'),
    subagent: read('src/features/sessions/acp/AcpSubagentCard.tsx'),
    process: read('src/features/sessions/acp/AcpProcess.tsx'),
    model: read('src/features/sessions/acp/timelineModel.ts'),
  };
  assert.match(sources.card, /useViewMemory<boolean \| null>\(`card:\$\{call\.id\}`/);
  assert.match(sources.step, /useViewMemory<boolean \| null>\(`step:\$\{item\.id\}`/);
  assert.match(sources.thought, /useViewMemory<boolean \| null>\(`thought:\$\{message\.id\}`/);
  assert.match(sources.subagent, /useViewMemory<boolean \| null>\(`subagent:\$\{item\.id\}`/);
  assert.match(sources.process, /useViewMemory<StepWindow \| null>\(`window:\$\{segment\.id\}`/);
  assert.match(sources.model, /id: `process:\$\{chunk\[0\]\.id\}`/);
  assert.match(sources.model, /id: `tool-group:\$\{first\.id\}`/);
  assert.deepEqual([...DETAIL_FOLD_PREFIXES].sort(), ['card:', 'process:', 'step:', 'subagent:', 'thought:', 'tool-group:', 'window:process:'].sort());

  // Each view opens by default under the switch, and a reader's own choice still wins.
  for (const [name, source] of Object.entries(sources)) {
    if (name === 'model') continue;
    assert.match(source, /useContext\(AcpDetailContext\)/, `${name} reads the detail switch`);
  }
  assert.match(sources.card, /override \?\? \(defaultOpen \|\| \(detail && !receiptDocked\)\)/);
  assert.match(sources.step, /override \?\? \(answerable \|\| detail\)/);
  assert.match(sources.thought, /thoughtChoice \?\? detail/);
  assert.match(sources.subagent, /choice \?\? \(detail \|\| hasLiveCard\)/);
  assert.match(sources.process, /choice \?\? \(detail \|\| hasLiveBlockingCard \|\| interrupted\)/);
  assert.match(read('src/features/sessions/acp/AcpToolGroup.tsx'), /choice \?\? detail/);
});

test('Ctrl+O is the chord on every platform and never fires while an input method composes', () => {
  const key = (overrides = {}) => ({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: 'o', code: 'KeyO', isComposing: false, keyCode: 79, ...overrides });
  assert.equal(isAcpDetailChord(key()), true);
  assert.equal(isAcpDetailChord(key({ key: 'O' })), true);
  // A keyboard layout that reports another character still has the physical key.
  assert.equal(isAcpDetailChord(key({ key: 'щ' })), true);
  assert.equal(isAcpDetailChord(key({ isComposing: true })), false);
  assert.equal(isAcpDetailChord(key({ keyCode: 229, key: 'Process' })), false);
  assert.equal(isAcpDetailChord(key({ ctrlKey: false })), false);
  assert.equal(isAcpDetailChord(key({ metaKey: true })), false);
  assert.equal(isAcpDetailChord(key({ shiftKey: true })), false);
  assert.equal(isAcpDetailChord(key({ altKey: true })), false);
  assert.equal(isAcpDetailChord(key({ key: 'p', code: 'KeyP' })), false);

  const workbench = read('src/features/sessions/SessionWorkbench.tsx');
  assert.match(workbench, /isAcpDetailChord\(event\) && selectedIdRef\.current && acpStore\.has\(selectedIdRef\.current\)/);
  assert.match(workbench, /!target\?\.closest\('\.xterm'\)/);
  assert.match(workbench, /toggleAcpDetail\(pane\?\.dataset\.paneSession \?\? selectedIdRef\.current\)/);
  const shortcuts = read('src/features/sessions/WorkbenchShortcuts.tsx');
  assert.match(shortcuts, /\{ keys: \[\['Ctrl', 'O'\]\], label: t\('sessions\.kbAcpDetailView'\) \}/);
  const conversation = read('src/features/sessions/AcpConversation.tsx');
  assert.match(conversation, /<ViewMemoryEpochContext\.Provider value=\{detailView\.epoch\}><AcpDetailContext\.Provider value=\{detailView\.detail\}>/);
  assert.match(conversation, /data-acp-detail=\{detailView\.detail \? '' : undefined\}/);
});

const STAGE_LABELS = {
  acpHistoryOpen: 'history', acpForkConversation: 'fork', acpForkConversationHint: 'fork hint',
  acpNewWithSummary: 'summary', acpNewWithSummaryHint: 'summary hint', acpNewConversation: 'new',
  cloneSession: 'clone', restartSession: 'restart', restartHint: 'restart hint', acpFallbackTerminal: 'terminal',
  acpExportMarkdown: 'export', acpDiagnosticsLabel: 'diagnostics', acpDeleteHistory: 'delete', acpDeleteHistoryHint: 'delete hint',
  taskChanges: 'changes', reviewHint: 'review hint', openFolder: 'folder', copyPath: 'copy', worktreeSetupOpen: 'worktrees',
  renameSession: 'rename', pinLabel: 'pin', menuAppearance: 'appearance', menuShortcuts: 'shortcuts',
  acpDetailView: '显示详细过程', acpDetailViewHint: '展开工具调用、思考和中间步骤（仅本会话）',
  acpEndTurn: 'end', acpEndTurnHint: 'end hint', closeLabel: 'close',
};

function stageContext(overrides = {}) {
  return {
    isAcp: true, acpIsLive: true, declaredList: false, declaredFork: false, canDeleteHistory: false, turnInFlight: false,
    diagnosticsCount: 0, running: true, busy: false, reviewBusy: false, hasDirectory: true, hasLocalProject: false,
    isRemote: false, worktreeCount: 0, pinned: false, labels: STAGE_LABELS, ...overrides,
  };
}

test('the stage menu offers the detailed process as a checkable entry inside the More submenu view group', () => {
  let toggled = 0;
  const nodes = buildStageMoreMenu(stageContext({ detailView: true, callbacks: { onToggleDetailView: () => { toggled += 1; } } }));
  const moreSubmenu = nodes.find((node) => node.kind === 'submenu' && node.id === 'stage-more-submenu');
  assert.ok(moreSubmenu, 'More submenu exists');
  const ids = moreSubmenu.items.map((node) => node.id);
  const at = ids.indexOf('acp-detail-view');
  assert.ok(at > ids.indexOf('stage-more-view-divider'), 'after the view divider inside More submenu');
  assert.ok(at < ids.indexOf('appearance') && at < ids.indexOf('shortcuts'));
  const item = moreSubmenu.items[at];
  assert.equal(item.label, '显示详细过程');
  assert.equal(item.checked, true);
  assert.equal(item.ariaPressed, true);
  assert.equal(item.shortcut, 'Ctrl+O');
  assert.equal(item.ariaDescription, STAGE_LABELS.acpDetailViewHint);
  assert.equal(item.dataAttrs['data-acp-menu-detail'], '');
  item.onSelect();
  assert.equal(toggled, 1);

  const off = flattenMenuActions(buildStageMoreMenu(stageContext({ detailView: false }))).find((action) => action.id === 'acp-detail-view');
  assert.equal(off?.checked, false);
  // Outside a conversation view, or in a terminal, there is no switch.
  assert.ok(!flattenMenuActions(buildStageMoreMenu(stageContext())).some((action) => action.id === 'acp-detail-view'));
  assert.ok(!flattenMenuActions(buildStageMoreMenu(stageContext({ isAcp: false, detailView: false }))).some((action) => action.id === 'acp-detail-view'));
  // Icons keep one meaning per menu.
  const icons = flattenMenuActions(nodes).map((action) => action.icon);
  assert.equal(new Set(icons).size, icons.length);

  const { reviewBusy: _reviewBusy, detailView: _detailView, ...rowContext } = stageContext();
  const row = buildSessionRowMenu({ ...rowContext, canOpenBeside: false });
  assert.ok(!flattenMenuActions(row).some((action) => action.id === 'acp-detail-view'));

  const workbench = read('src/features/sessions/SessionWorkbench.tsx');
  assert.match(workbench, /detailView: conversation \? readAcpDetail\(session\.id\) : undefined/);
  assert.match(workbench, /onToggleDetailView: \(\) => \{ toggleAcpDetail\(session\.id\); \}/);
});

const PERMISSION_OPTIONS = [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }];

function message(id, role, text, turnId = 'turn-1') {
  return { kind: 'message', id, role, text, turnId, subagent: null };
}

function tool(id, title, toolKind, status, extra = {}) {
  return {
    kind: 'tool', id, callId: `call-${id}`, title, toolKind, status, content: [], locations: [], rawInput: null,
    capabilities: [], turnId: 'turn-1', subagent: null, permission: null, ...extra,
  };
}

test('a batch approval counts the held cards: the process never reads "0 steps"', () => {
  const timeline = [
    message('m1', 'user', 'run the three checks'),
    message('m2', 'agent', 'About to run 3 commands.'),
    tool('b1', 'node --test', 'execute', 'pending', { permission: { requestId: 'b1', turnId: 'turn-1', options: PERMISSION_OPTIONS } }),
    tool('b2', 'npm run test:unit', 'execute', 'pending', { permission: { requestId: 'b2', turnId: 'turn-1', options: PERMISSION_OPTIONS } }),
    tool('b3', 'npm run build', 'execute', 'pending', { permission: { requestId: 'b3', turnId: 'turn-1', options: PERMISSION_OPTIONS } }),
  ];
  const segments = buildSegments(timeline, { turnOpen: true, pending: ['b1', 'b2', 'b3'] });
  const process = segments.find((segment) => segment.kind === 'process');
  assert.ok(process);
  const cards = segments.filter((segment) => segment.kind === 'item' && segment.item.kind === 'tool');
  assert.equal(cards.length, 3);
  assert.equal(process.summary.steps, cards.length);
  assert.equal(process.summary.waiting, 3);

  // Answered one by one, each card joins the process and the count stays the same.
  const partly = buildSegments(timeline, { turnOpen: true, pending: ['b2', 'b3'] });
  const partlyProcess = partly.find((segment) => segment.kind === 'process');
  assert.equal(partlyProcess.summary.steps, 3);
  assert.equal(partlyProcess.summary.waiting, 2);
  assert.ok(partlyProcess.items.some((item) => item.id === 'b1'));

  // Nothing waits: the plain summary, without a waiting count.
  const done = buildSegments(timeline.map((item) => item.kind === 'tool' ? { ...item, status: 'completed', permission: null } : item), { turnOpen: false, pending: [] });
  const doneProcess = done.find((segment) => segment.kind === 'process');
  assert.equal(doneProcess.summary.steps, 3);
  assert.equal(doneProcess.summary.waiting, undefined);
});

test('a step blocked on an outside-directory access card waits instead of running', () => {
  const access = { kind: 'access', id: 'access-r1', accessKind: 'read', path: 'D:\\shared\\tokens.css', detail: null, decision: 'pending', requestId: 'access-r1-request', diff: null, turnId: 'turn-1', subagent: null, userPath: null };
  const timeline = [
    message('m1', 'user', 'compare the shared tokens'),
    tool('a0', 'Read local.css', 'read', 'in_progress', { locations: [{ path: 'C:\\Projects\\cliora\\local.css', line: null }] }),
    tool('a1', 'Read D:\\shared\\tokens.css', 'read', 'in_progress', { locations: [{ path: 'D:/shared/tokens.css', line: null }] }),
    access,
  ];
  const segments = buildSegments(timeline, { turnOpen: true, pending: ['access-r1-request'] });
  const process = segments.find((segment) => segment.kind === 'process');
  // The call naming the path waits; its sibling keeps running.
  assert.deepEqual(process.awaiting, ['a1']);
  assert.equal(process.activity?.kind, 'waiting');

  // No call names the path: the latest active call before the request waits.
  const unnamed = timeline.map((item) => item.id === 'a1' ? { ...item, title: 'Read file', locations: [] } : item);
  assert.deepEqual(buildSegments(unnamed, { turnOpen: true, pending: ['access-r1-request'] }).find((segment) => segment.kind === 'process').awaiting, ['a1']);

  // Answered (no longer pending) or the turn ended: nothing waits.
  assert.deepEqual(buildSegments(timeline, { turnOpen: true, pending: [] }).find((segment) => segment.kind === 'process').awaiting, []);
  assert.deepEqual(buildSegments(timeline, { turnOpen: false, pending: ['access-r1-request'] }).find((segment) => segment.kind === 'process').awaiting, []);

  // The view: "awaiting approval" with no timer and no spinner; the dock owns the title.
  const step = read('src/features/sessions/acp/AcpStep.tsx');
  assert.match(step, /const waitingApproval = !ended && stepRunning\(call\.status\) && \(awaiting \|\| answerable\);/);
  assert.match(step, /\{!waitingApproval && <AcpDuration /);
  assert.match(step, /'sessions\.taskNeedsApproval'/);
  const card = read('src/features/sessions/acp/AcpToolCard.tsx');
  assert.match(card, /\{!waitingApproval && <AcpDuration /);
  const accessCard = read('src/features/sessions/acp/AcpAccessCard.tsx');
  const receipt = accessCard.slice(accessCard.indexOf('dockedReceipt && !docked'), accessCard.indexOf('if (pending && answerable && access.requestId) {'));
  assert.doesNotMatch(receipt, /accessTitleKey/);
  assert.match(receipt, /sessions\.acpAccessReceiptWaiting/);
  assert.match(receipt, /sessions\.acpAccessReceiptView/);
});

function memoryStorage() {
  const store = new Map();
  return {
    store,
    storage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: (key) => { store.delete(key); },
    },
  };
}

test('kept hunk marks follow a remapped session id and go with a closed one', () => {
  const previous = globalThis.window;
  const { store, storage } = memoryStorage();
  globalThis.window = { localStorage: storage };
  try {
    reloadDiffKeptFromStorage();
    keepDiffHunks('old-id', [{ path: 'src/a.ts', hash: 'h1' }, { path: 'src/b.ts', hash: 'h2' }]);
    keepDiffHunks('new-id', [{ path: 'src/a.ts', hash: 'h1' }, { path: 'src/c.ts', hash: 'h3' }]);
    remapDiffKept('old-id', 'new-id');
    assert.equal(isDiffHunkKept('old-id', 'src/a.ts', 'h1'), false);
    assert.deepEqual([...keptHunkHashes('new-id', 'src/a.ts')], ['h1']);
    assert.equal(isDiffHunkKept('new-id', 'src/b.ts', 'h2'), true);
    assert.equal(isDiffHunkKept('new-id', 'src/c.ts', 'h3'), true);
    const persisted = JSON.parse(store.get(ACP_DIFF_KEPT_STORAGE_KEY));
    assert.equal(persisted['old-id'], undefined);
    assert.equal(persisted['new-id'].length, 3);

    // A no-op remap changes nothing.
    remapDiffKept('missing', 'new-id');
    remapDiffKept('new-id', 'new-id');
    remapDiffKept('', 'new-id');
    assert.equal(JSON.parse(store.get(ACP_DIFF_KEPT_STORAGE_KEY))['new-id'].length, 3);

    // The bound holds after merging.
    keepDiffHunks('big', Array.from({ length: ACP_DIFF_KEPT_MAX_PER_SESSION }, (_, index) => ({ path: 'src/big.ts', hash: `b${index}` })));
    keepDiffHunks('big-old', [{ path: 'src/extra.ts', hash: 'x' }]);
    remapDiffKept('big-old', 'big');
    assert.equal(JSON.parse(store.get(ACP_DIFF_KEPT_STORAGE_KEY)).big.length, ACP_DIFF_KEPT_MAX_PER_SESSION);
    assert.equal(isDiffHunkKept('big', 'src/extra.ts', 'x'), true);

    clearDiffKept('new-id');
    assert.equal(isDiffHunkKept('new-id', 'src/b.ts', 'h2'), false);
    clearDiffKept('big');
    reloadDiffKeptFromStorage();
    assert.equal(isDiffHunkKept('new-id', 'src/c.ts', 'h3'), false);
  } finally {
    globalThis.window = previous;
    reloadDiffKeptFromStorage();
  }
});

test('diff comments follow a remapped session id and go with a closed one, wired into the workbench', () => {
  const previous = globalThis.window;
  const { storage } = memoryStorage();
  globalThis.window = { localStorage: storage };
  try {
    reloadDiffCommentsFromStorage();
    addDiffComment('restored-old', { path: 'src/a.ts', side: 'new', line: 3, lineKind: 'add', codeExcerpt: 'const a = 1;', body: 'name it' });
    remapDiffComments('restored-old', 'restored-new');
    assert.equal(readDiffComments('restored-old').length, 0);
    assert.equal(readDiffComments('restored-new').length, 1);
    clearDiffComments('restored-new');
    assert.equal(readDiffComments('restored-new').length, 0);
  } finally {
    globalThis.window = previous;
    reloadDiffCommentsFromStorage();
  }

  const workbench = read('src/features/sessions/SessionWorkbench.tsx');
  const remap = workbench.slice(workbench.indexOf('function remapSessionMetadata('), workbench.indexOf('setInspectorPrefs', workbench.indexOf('function remapSessionMetadata(')));
  assert.match(remap, /remapAcpDraft\(oldId, newId\);[\s\S]*remapDiffComments\(oldId, newId\);[\s\S]*remapDiffKept\(oldId, newId\);/);
  const forget = workbench.slice(workbench.indexOf('function forgetSession('), workbench.indexOf('setRenamingSessionId', workbench.indexOf('function forgetSession(')));
  assert.match(forget, /if \(!options\?\.preserveArrangement\) \{[\s\S]*clearAcpDraft\(id\);[\s\S]*clearDiffComments\(id\);[\s\S]*clearDiffKept\(id\);/);
});
