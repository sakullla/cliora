import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildConversationTargetMenu,
  buildSessionRowMenu,
  buildStageMoreMenu,
  computeRootMenuPosition,
  computeSubmenuPosition,
  countTopLevelEntries,
  flattenMenuActions,
  pruneMenuNodes,
} from '../../src/features/sessions/workbenchMenuModel.ts';
import {
  buildSearchSnippet,
  searchAcpTimeline,
  searchOpenAcpSessions,
} from '../../src/features/sessions/acp/acpSearch.ts';

const STAGE_LABELS = {
  groupNewAndBranch: '新建与分支',
  groupSessionAndDiagnostics: '会话与诊断',
  groupDirectoryAndCode: '目录与代码',
  groupOrganizeAndView: '整理与视图',
  acpHistoryOpen: '历史会话…',
  acpForkConversation: '分叉为新会话',
  acpForkConversationHint: '分叉提示',
  acpNewWithSummary: '带摘要新建会话',
  acpNewWithSummaryHint: '摘要提示',
  acpNewConversation: '新开一个对话',
  cloneSession: '克隆会话',
  restartSession: '重新启动',
  restartHint: '重启提示',
  acpFallbackTerminal: '改用终端在此目录启动',
  acpExportMarkdown: '导出 Markdown',
  acpDiagnosticsLabel: '诊断信息 (2)',
  acpDiagnosticsBadge: '2 条',
  acpDeleteHistory: '删除历史会话…',
  acpDeleteHistoryHint: '删除历史提示',
  taskChanges: '在 Twiglane 中查看改动',
  reviewHint: '改动提示',
  openFolder: '打开所在文件夹',
  copyPath: '复制工作目录路径',
  worktreeSetupOpen: '管理工作树…',
  renameSession: '重命名会话',
  pinLabel: '置顶会话',
  reviewMarkLabel: '标记待审阅',
  reviewMarkHint: '审阅提示',
  collapseLabel: '收起为后台',
  collapseHint: '收起提示',
  menuAppearance: '阅读与终端外观',
  menuShortcuts: '键盘快捷键',
  acpEndTurn: '结束本轮',
  acpEndTurnHint: '结束本轮提示',
  closeLabel: '关闭会话',
  closeHint: '关闭提示',
};

const ROW_LABELS = {
  groupNewAndBranch: STAGE_LABELS.groupNewAndBranch,
  groupSessionAndDiagnostics: STAGE_LABELS.groupSessionAndDiagnostics,
  groupDirectoryAndCode: STAGE_LABELS.groupDirectoryAndCode,
  acpHistoryOpen: STAGE_LABELS.acpHistoryOpen,
  acpForkConversation: STAGE_LABELS.acpForkConversation,
  acpForkConversationHint: STAGE_LABELS.acpForkConversationHint,
  acpNewWithSummary: STAGE_LABELS.acpNewWithSummary,
  acpNewWithSummaryHint: STAGE_LABELS.acpNewWithSummaryHint,
  acpNewConversation: STAGE_LABELS.acpNewConversation,
  cloneSession: STAGE_LABELS.cloneSession,
  restartSession: STAGE_LABELS.restartSession,
  restartHint: STAGE_LABELS.restartHint,
  acpFallbackTerminal: STAGE_LABELS.acpFallbackTerminal,
  acpExportMarkdown: STAGE_LABELS.acpExportMarkdown,
  acpDiagnosticsLabel: STAGE_LABELS.acpDiagnosticsLabel,
  acpDiagnosticsBadge: STAGE_LABELS.acpDiagnosticsBadge,
  acpDeleteHistory: STAGE_LABELS.acpDeleteHistory,
  acpDeleteHistoryHint: STAGE_LABELS.acpDeleteHistoryHint,
  openFolder: STAGE_LABELS.openFolder,
  copyPath: STAGE_LABELS.copyPath,
  worktreeSetupOpen: STAGE_LABELS.worktreeSetupOpen,
  renameSession: STAGE_LABELS.renameSession,
  pinLabel: STAGE_LABELS.pinLabel,
  reviewMarkLabel: STAGE_LABELS.reviewMarkLabel,
  reviewMarkHint: STAGE_LABELS.reviewMarkHint,
  collapseLabel: STAGE_LABELS.collapseLabel,
  collapseHint: STAGE_LABELS.collapseHint,
  peekSession: '临时查看',
  openBeside: '与 Codex 并排显示',
  acpEndTurn: STAGE_LABELS.acpEndTurn,
  acpEndTurnHint: STAGE_LABELS.acpEndTurnHint,
  closeLabel: STAGE_LABELS.closeLabel,
  closeHint: STAGE_LABELS.closeHint,
};

function makeSnapshot(id, timeline, overrides = {}) {
  return {
    id,
    toolId: 'codex',
    projectId: null,
    directory: '/repo/demo',
    mode: 'normal',
    state: 'idle',
    seq: 1,
    hasSshOwner: false,
    endReason: null,
    nativeSessionId: `native-${id}`,
    timeline,
    pending: [],
    terminals: [],
    diagnostics: [],
    info: { title: `Session ${id}` },
    ...overrides,
  };
}

function userMsg(id, text, turnId = 't1') {
  return { kind: 'message', id, role: 'user', text, turnId, subagent: null };
}

function agentMsg(id, text, turnId = 't1') {
  return { kind: 'message', id, role: 'agent', text, turnId, subagent: null };
}

function thoughtMsg(id, text, turnId = 't1') {
  return { kind: 'message', id, role: 'thought', text, turnId, subagent: null };
}

function toolItem(id, title, outputText, turnId = 't1') {
  return {
    kind: 'tool',
    id,
    callId: `call-${id}`,
    title,
    toolKind: 'read',
    status: 'completed',
    content: outputText ? [{ type: 'text', text: outputText }] : [],
    locations: [],
    rawInput: null,
    capabilities: [],
    turnId,
    subagent: null,
  };
}

test('buildStageMoreMenu compresses live ACP menu to <=8 top-level items with 4 submenus and zero action loss', () => {
  const nodes = buildStageMoreMenu({
    isAcp: true,
    acpIsLive: true,
    declaredList: true,
    declaredFork: true,
    canDeleteHistory: true,
    turnInFlight: true,
    diagnosticsCount: 2,
    running: true,
    busy: false,
    reviewBusy: false,
    hasDirectory: true,
    hasLocalProject: true,
    isRemote: false,
    worktreeCount: 3,
    pinned: true,
    reviewMarked: false,
    collapsed: false,
    labels: STAGE_LABELS,
  });

  const topCount = countTopLevelEntries(nodes);
  assert.ok(topCount <= 8, `expected <= 8 top-level entries, got ${topCount}`);
  assert.equal(topCount, 7);

  const submenus = nodes.filter((node) => node.kind === 'submenu');
  assert.deepEqual(
    submenus.map((item) => item.id),
    ['new-and-branch', 'session-and-diagnostics', 'directory-and-code', 'organize-and-view'],
  );

  // Badges surfaced on parent submenu triggers.
  const diagGroup = submenus.find((item) => item.id === 'session-and-diagnostics');
  assert.equal(diagGroup.badge, '2 条');
  assert.equal(diagGroup.badgeTone, 'warning');
  const dirGroup = submenus.find((item) => item.id === 'directory-and-code');
  assert.equal(dirGroup.badge, 3);

  // All 19 original actions preserved with their data attributes.
  const allActions = flattenMenuActions(nodes);
  assert.equal(allActions.length, 19);
  const byId = new Map(allActions.map((item) => [item.id, item]));
  assert.equal(byId.get('acp-history')?.dataAttrs?.['data-acp-menu-history'], '');
  assert.equal(byId.get('acp-fork')?.dataAttrs?.['data-acp-menu-fork'], '');
  assert.equal(byId.get('acp-export')?.dataAttrs?.['data-acp-menu-export'], '');
  assert.equal(byId.get('acp-diagnostics')?.dataAttrs?.['data-acp-menu-diagnostics'], '');
  assert.equal(byId.get('acp-delete-history')?.dataAttrs?.['data-acp-menu-delete-history'], '');
  assert.equal(byId.get('rename-session')?.dataAttrs?.['data-session-menu-rename'], '');
  assert.equal(byId.get('appearance')?.dataAttrs?.['data-workbench-menu-appearance'], '');
  assert.equal(byId.get('shortcuts')?.dataAttrs?.['data-workbench-menu-shortcuts'], '');
  assert.equal(byId.get('acp-end-turn')?.dataAttrs?.['data-acp-menu-end-turn'], '');
  assert.equal(byId.get('close-session')?.dataAttrs?.['data-acp-menu-close'], '');
  assert.equal(byId.get('close-session')?.danger, true);
  assert.equal(byId.get('pin-session')?.checked, true);
});

test('buildStageMoreMenu promotes single-item groups and prunes empty groups for terminal & remote sessions', () => {
  // Terminal session with no directory: new-and-branch has 1 item -> promoted;
  // session-and-diagnostics has 0 items -> pruned; directory-and-code has 1 item (worktree) -> promoted.
  const terminalNodes = buildStageMoreMenu({
    isAcp: false,
    acpIsLive: false,
    declaredList: false,
    declaredFork: false,
    canDeleteHistory: false,
    turnInFlight: false,
    diagnosticsCount: 0,
    running: true,
    busy: false,
    reviewBusy: false,
    hasDirectory: false,
    hasLocalProject: false,
    isRemote: false,
    worktreeCount: 0,
    pinned: false,
    reviewMarked: false,
    collapsed: false,
    labels: STAGE_LABELS,
  });

  const submenus = terminalNodes.filter((node) => node.kind === 'submenu');
  assert.deepEqual(submenus.map((item) => item.id), ['organize-and-view']);
  const topIds = terminalNodes.filter((node) => node.kind !== 'divider').map((node) => node.id);
  assert.ok(topIds.includes('terminal-clone-or-restart'), 'single-item new-and-branch should promote clone/restart');
  assert.ok(topIds.includes('worktree-setup'), 'single-item directory-and-code should promote worktree setup');
  assert.ok(!topIds.includes('session-and-diagnostics'), 'empty group must be pruned');

  // Remote ACP session without fork or directory: uses summary action and prunes empty directory group.
  const remoteAcpNodes = buildStageMoreMenu({
    isAcp: true,
    acpIsLive: true,
    declaredList: false,
    declaredFork: false,
    canDeleteHistory: false,
    turnInFlight: false,
    diagnosticsCount: 0,
    running: true,
    busy: false,
    reviewBusy: false,
    hasDirectory: false,
    hasLocalProject: false,
    isRemote: true,
    worktreeCount: 0,
    pinned: false,
    reviewMarked: false,
    collapsed: false,
    labels: STAGE_LABELS,
  });
  const remoteSubmenuIds = remoteAcpNodes.filter((node) => node.kind === 'submenu').map((node) => node.id);
  assert.ok(!remoteSubmenuIds.includes('directory-and-code'));
  const remoteActions = flattenMenuActions(remoteAcpNodes);
  assert.ok(remoteActions.some((action) => action.id === 'acp-summary' && action.dataAttrs?.['data-acp-menu-summary'] === ''));
  assert.ok(!remoteActions.some((action) => action.id === 'acp-fork'));
});

test('R5 buildStageMoreMenu offers the detailed process as a checkable view entry with Ctrl+O, only for a conversation view', () => {
  const base = {
    isAcp: true,
    acpIsLive: true,
    declaredList: true,
    declaredFork: true,
    canDeleteHistory: false,
    turnInFlight: false,
    diagnosticsCount: 0,
    running: true,
    busy: false,
    reviewBusy: false,
    hasDirectory: true,
    hasLocalProject: true,
    isRemote: false,
    worktreeCount: 0,
    pinned: false,
    reviewMarked: false,
    collapsed: false,
  };
  let toggled = 0;
  const labels = { ...STAGE_LABELS, acpDetailView: '显示详细过程', acpDetailViewHint: '展开工具调用、思考和中间步骤' };
  const build = (extra) => buildStageMoreMenu({ ...base, labels, callbacks: { onToggleDetailView: () => { toggled += 1; } }, ...extra });

  for (const detailView of [false, true]) {
    const nodes = build({ detailView });
    // No new top-level entry: it sits in "整理与视图" beside the other view entries.
    assert.equal(countTopLevelEntries(nodes), 6);
    assert.ok(!nodes.some((node) => node.id === 'acp-detail-view'));
    const organize = nodes.find((node) => node.id === 'organize-and-view');
    const ids = organize.items.map((node) => node.id);
    assert.deepEqual(ids.slice(ids.indexOf('organize-divider')), ['organize-divider', 'acp-detail-view', 'appearance', 'shortcuts']);
    const entry = organize.items.find((node) => node.id === 'acp-detail-view');
    assert.equal(entry.label, '显示详细过程');
    assert.equal(entry.checked, detailView);
    assert.equal(entry.ariaPressed, detailView);
    assert.equal(entry.shortcut, 'Ctrl+O');
    assert.equal(entry.ariaDescription, '展开工具调用、思考和中间步骤');
    assert.equal(entry.dataAttrs['data-acp-menu-detail'], '');
    entry.onSelect();
  }
  assert.equal(toggled, 2);

  // A terminal, or a view that offers no switch (a peek), has no entry.
  const without = (extra) => !flattenMenuActions(build(extra)).some((action) => action.id === 'acp-detail-view');
  assert.ok(without({ isAcp: false, detailView: false }));
  assert.ok(without({ detailView: undefined }));
  assert.ok(without({ detailView: false, labels: STAGE_LABELS }));
  // The session row menu never carries it.
  const row = buildSessionRowMenu({ ...base, canPeek: false, canOpenBeside: false, labels: ROW_LABELS });
  assert.ok(!flattenMenuActions(row).some((action) => action.id === 'acp-detail-view'));
});

test('R5 the shortcut panel and the workbench key handler both carry Ctrl+O for the detailed process', () => {
  const workbenchSrc = readFileSync(new URL('../../src/features/sessions/SessionWorkbench.tsx', import.meta.url), 'utf8');
  const shortcutsSrc = readFileSync(new URL('../../src/features/sessions/WorkbenchShortcuts.tsx', import.meta.url), 'utf8');
  assert.match(shortcutsSrc, /\{ keys: \[\['Ctrl', 'O'\]\], label: t\('sessions\.kbAcpDetailView'\) \}/);
  assert.match(workbenchSrc, /event\.ctrlKey && !event\.metaKey && !event\.shiftKey && !event\.altKey && \(event\.key\.toLowerCase\(\) === 'o'/);
  assert.match(workbenchSrc, /closest\('\.xterm'\)/);
  assert.match(workbenchSrc, /toggleAcpDetail\(/);
  assert.match(workbenchSrc, /onToggleDetailView: \(\) => \{ toggleAcpDetail\(session\.id\); \}/);
});

test('pruneMenuNodes strips redundant dividers and recursively promotes single-item submenus', () => {
  const pruned = pruneMenuNodes([
    { kind: 'divider', id: 'd0' },
    { kind: 'submenu', id: 'empty', label: 'Empty', icon: 'info', items: [{ kind: 'divider', id: 'ed1' }] },
    {
      kind: 'submenu',
      id: 'single',
      label: 'Single',
      icon: 'folder',
      items: [
        { kind: 'divider', id: 'sd1' },
        { kind: 'action', id: 'only', label: 'Only', icon: 'copy' },
        { kind: 'divider', id: 'sd2' },
      ],
    },
    { kind: 'divider', id: 'd1' },
    { kind: 'divider', id: 'd2' },
    { kind: 'action', id: 'tail', label: 'Tail', icon: 'close' },
    { kind: 'divider', id: 'd3' },
  ]);

  assert.deepEqual(
    pruned.map((node) => `${node.kind}:${node.id}`),
    ['action:only', 'divider:d1', 'action:tail'],
  );
});

test('buildSessionRowMenu keeps high-frequency row actions at level 1 and folds secondary actions cleanly', () => {
  const nodes = buildSessionRowMenu({
    isAcp: true,
    acpIsLive: true,
    declaredList: true,
    declaredFork: false,
    canDeleteHistory: false,
    turnInFlight: false,
    diagnosticsCount: 1,
    running: true,
    busy: false,
    hasDirectory: true,
    hasLocalProject: false,
    isRemote: true,
    worktreeCount: 0,
    pinned: false,
    reviewMarked: true,
    collapsed: false,
    canPeek: true,
    canOpenBeside: true,
    labels: ROW_LABELS,
  });

  const topIds = nodes.filter((node) => node.kind !== 'divider').map((node) => node.id);
  // Frequent actions stay directly accessible at level 1.
  for (const id of ['pin-session', 'review-mark', 'collapse-session', 'rename-session', 'peek-session', 'open-beside', 'close-session']) {
    assert.ok(topIds.includes(id), `expected ${id} at top level`);
  }
  // Remote directory group only has copyPath -> auto-promoted to level 1!
  assert.ok(topIds.includes('copy-path'));
  assert.ok(!topIds.includes('directory-and-code'));
  // Secondary ACP actions remain grouped in submenus.
  assert.ok(topIds.includes('new-and-branch'));
  assert.ok(topIds.includes('session-and-diagnostics'));
});

test('computeRootMenuPosition & computeSubmenuPosition flip left at right edge and clamp cleanly for 720px and 1360px', () => {
  for (const width of [720, 1360]) {
    const viewport = { width, height: 640 };
    const rootPos = computeRootMenuPosition({ x: width - 12, y: 42 }, { width: 220, height: 260 }, viewport);
    assert.ok(rootPos.left >= 8);
    assert.ok(rootPos.left + 220 <= width - 8);
    assert.equal(rootPos.top, 42);

    const rootRect = {
      left: rootPos.left,
      top: rootPos.top,
      right: rootPos.left + 220,
      bottom: rootPos.top + 260,
      width: 220,
      height: 260,
    };
    const parentRect = {
      left: rootRect.left + 4,
      top: rootRect.top + 60,
      right: rootRect.right - 4,
      bottom: rootRect.top + 90,
      width: 212,
      height: 30,
    };
    const subPos = computeSubmenuPosition(parentRect, { width: 220, height: 180 }, viewport, { rootRect });
    assert.equal(subPos.side, 'left', `at ${width}px right-edge menu should flip submenu left`);
    assert.ok(subPos.left >= 8, `submenu left (${subPos.left}) must stay inside 8px margin`);
    assert.ok(subPos.left + 220 <= rootRect.left, 'flipped submenu should sit to the left of root menu');
    assert.ok(subPos.top >= 8 && subPos.top + 180 <= viewport.height - 8);
  }

  // Left rail menu opens right when space is available.
  const railRoot = { left: 200, top: 100, right: 420, bottom: 380, width: 220, height: 280 };
  const railParent = { left: 204, top: 220, right: 416, bottom: 250, width: 212, height: 30 };
  const railSub = computeSubmenuPosition(railParent, { width: 210, height: 160 }, { width: 1360, height: 800 }, { rootRect: railRoot });
  assert.equal(railSub.side, 'right');
  assert.equal(railSub.left, 424);

  // Near bottom edge aligns upward and stays clamped.
  const bottomParent = { left: 204, top: 580, right: 416, bottom: 610, width: 212, height: 30 };
  const bottomSub = computeSubmenuPosition(bottomParent, { width: 210, height: 220 }, { width: 1360, height: 640 }, { rootRect: railRoot });
  assert.ok(bottomSub.top >= 8);
  assert.ok(bottomSub.top + 220 <= 640 - 8);
});

test('searchOpenAcpSessions searches across multiple open ACP conversations, orders active first, and matches searchAcpTimeline indices', () => {
  const snapA = makeSnapshot('sess-a', [
    userMsg('u1', 'Please check the deployment pipeline config'),
    thoughtMsg('th1', 'Reviewing deployment token and pipeline stages'),
    agentMsg('a1', 'The pipeline succeeds after updating config.'),
    toolItem('tool1', 'Read pipeline.yml', 'steps:\n  - name: deploy-pipeline'),
  ]);
  const snapB = makeSnapshot('sess-b', [
    userMsg('u2', 'Unrelated chat about styling'),
    agentMsg('a2', 'Colors updated cleanly.'),
  ]);
  const snapC = makeSnapshot('sess-c', [
    userMsg('u3', 'Investigate Pipeline timeout in worker'),
    agentMsg('a3', 'Found a stalled pipeline step.'),
  ]);

  const result = searchOpenAcpSessions(
    [
      { sessionId: 'sess-a', title: 'Alpha', toolId: 'codex', toolName: 'Codex', projectId: null, directory: '/a', snapshot: snapA, active: false },
      { sessionId: 'sess-b', title: 'Beta', toolId: 'claude', toolName: 'Claude', projectId: null, directory: '/b', snapshot: snapB, active: false },
      { sessionId: 'sess-c', title: 'Gamma', toolId: 'codex', toolName: 'Codex', projectId: null, directory: '/c', snapshot: snapC, active: true },
    ],
    'pipeline',
    false,
  );

  assert.equal(result.sessionCount, 3);
  assert.equal(result.matchedSessionCount, 2);
  // Active session comes first.
  assert.deepEqual(result.groups.map((group) => group.sessionId), ['sess-c', 'sess-a']);

  // Verify 1:1 parity with searchAcpTimeline for sess-a (itemId, occurrence, groupId).
  const singleA = searchAcpTimeline(snapA, 'pipeline', false, { dockedAskUser: true });
  const crossA = result.groups.find((group) => group.sessionId === 'sess-a');
  assert.equal(crossA.matches.length, singleA.length);
  for (let i = 0; i < singleA.length; i += 1) {
    assert.equal(crossA.matches[i].itemId, singleA[i].itemId);
    assert.equal(crossA.matches[i].occurrence, singleA[i].occurrence);
    assert.equal(crossA.matches[i].groupId, singleA[i].groupId);
    const slice = crossA.matches[i].snippet.slice(
      crossA.matches[i].matchStart,
      crossA.matches[i].matchStart + crossA.matches[i].matchLength,
    );
    assert.equal(slice.toLowerCase(), 'pipeline');
  }

  // Case-sensitive search only matches exact casing "Pipeline" in sess-c.
  const caseResult = searchOpenAcpSessions(
    [
      { sessionId: 'sess-a', title: 'Alpha', toolId: 'codex', toolName: 'Codex', projectId: null, directory: '/a', snapshot: snapA },
      { sessionId: 'sess-c', title: 'Gamma', toolId: 'codex', toolName: 'Codex', projectId: null, directory: '/c', snapshot: snapC },
    ],
    'Pipeline',
    true,
  );
  assert.equal(caseResult.matchedSessionCount, 1);
  assert.equal(caseResult.groups[0].sessionId, 'sess-c');
  assert.equal(caseResult.groups[0].matches.length, 1);
});

test('searchOpenAcpSessions safely handles empty queries, regex metacharacters, secret placeholders, and truncation caps', () => {
  const secretToken = '{{cliora-secret:12345678-1234-4123-8123-123456789abc}}';
  const longPrefix = 'A'.repeat(90);
  const longSuffix = 'B'.repeat(90);
  const secretMsg = `${longPrefix} token=${secretToken} needle ${longSuffix}`;
  const regexMsg = 'Match literal [a-z]+(foo|bar)*?$\\ accurately';

  const snap = makeSnapshot('sess-sec', [
    userMsg('u-sec', secretMsg),
    agentMsg('a-re', regexMsg),
  ]);

  // Empty & whitespace query -> empty result without error.
  const empty = searchOpenAcpSessions(
    [{ sessionId: 'sess-sec', title: 'Sec', toolId: 'codex', toolName: 'Codex', projectId: null, directory: '/s', snapshot: snap }],
    '   ',
  );
  assert.equal(empty.totalMatches, 0);
  assert.equal(empty.groups.length, 0);

  // Regex special characters treated literally without error.
  const regexHit = searchOpenAcpSessions(
    [{ sessionId: 'sess-sec', title: 'Sec', toolId: 'codex', toolName: 'Codex', projectId: null, directory: '/s', snapshot: snap }],
    '[a-z]+(foo|bar)*?$\\',
  );
  assert.equal(regexHit.totalMatches, 1);
  assert.equal(regexHit.groups[0].matches[0].itemId, 'a-re');

  // Secret placeholder near snippet boundary is preserved intact (never sliced mid-placeholder).
  const excerpt = buildSearchSnippet(secretMsg, secretMsg.indexOf('needle'), 'needle'.length, 20);
  assert.ok(excerpt.snippet.includes(secretToken), `expected intact secret placeholder in snippet: ${excerpt.snippet}`);
  assert.equal(
    excerpt.snippet.slice(excerpt.matchStart, excerpt.matchStart + excerpt.matchLength),
    'needle',
  );

  // Per-session & global ceilings bound returned snippets cleanly.
  const repeated = Array.from({ length: 40 }, (_, i) => agentMsg(`m-${i}`, `hit-${i} alpha`)).slice();
  const capped = searchOpenAcpSessions(
    [
      { sessionId: 's1', title: 'S1', toolId: 'codex', toolName: 'Codex', projectId: null, directory: '/1', snapshot: makeSnapshot('s1', repeated) },
      { sessionId: 's2', title: 'S2', toolId: 'codex', toolName: 'Codex', projectId: null, directory: '/2', snapshot: makeSnapshot('s2', repeated) },
    ],
    'alpha',
    false,
    { maxMatchesPerSession: 10, maxTotalMatches: 15 },
  );
  assert.equal(capped.truncated, true);
  assert.equal(capped.shownMatches, 15);
  assert.equal(capped.totalMatches, 80);
  assert.equal(capped.groups[0].matches.length, 10);
  assert.equal(capped.groups[1].matches.length, 5);
  assert.equal(capped.groups[0].truncated, true);
  assert.equal(capped.groups[1].truncated, true);
});

test('SessionWorkbench & App wire R1 WorkbenchMenu, R2 onOpenRecords, R3 fork/summary prefill, and R6 forgetRestoreRow cleanup', () => {
  const workbenchSrc = readFileSync(new URL('../../src/features/sessions/SessionWorkbench.tsx', import.meta.url), 'utf8');
  const menuSrc = readFileSync(new URL('../../src/features/sessions/WorkbenchMenu.tsx', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  const zhSrc = readFileSync(new URL('../../src/i18n/locales/zh/sessions.ts', import.meta.url), 'utf8');
  const enSrc = readFileSync(new URL('../../src/i18n/locales/en/sessions.ts', import.meta.url), 'utf8');

  assert.match(workbenchSrc, /<WorkbenchMenu\b/);
  assert.match(workbenchSrc, /key=\{menuKey\}/);
  assert.match(workbenchSrc, /buildStageMoreMenu\(/);
  assert.match(workbenchSrc, /buildSessionRowMenu\(/);
  assert.match(workbenchSrc, /searchOpenAcpSessions\(/);
  assert.match(workbenchSrc, /pendingCrossFindRef/);
  assert.match(workbenchSrc, /clearAcpDraft\(savedId\);\s*clearDiffComments\(savedId\);/);
  assert.match(workbenchSrc, /forkSession:\s*async\s*\(id,\s*sourceNativeId,\s*messageId,\s*options\)/);
  assert.match(workbenchSrc, /prefillDraftOnly:\s*!!options\?\.prefillDraft/);
  assert.match(workbenchSrc, /if \(!newDialogOpen \|\| !launcherOpen\) dialogPrefillDraftOnly\.current = false;/);
  assert.match(appSrc, /onOpenRecords=\{\(\)\s*=>\s*\{\s*void go\('records'\);\s*\}\}/);

  // WorkbenchMenu must never reset rootBox to null in a passive useEffect after useLayoutEffect measures it.
  assert.doesNotMatch(menuSrc, /setRootBox\(\s*null\s*\)/);
  assert.match(menuSrc, /setRootBox\(\(prev\)\s*=>/);

  for (const key of [
    'menuGroupNewAndBranch',
    'menuGroupSessionAndDiagnostics',
    'menuGroupDirectoryAndCode',
    'menuGroupOrganizeAndView',
    'acpFindScopeCurrent',
    'acpFindScopeAllCount',
    'acpFindAllOpenRecords',
  ]) {
    assert.ok(zhSrc.includes(`${key}:`), `zh sessions locale missing ${key}`);
    assert.ok(enSrc.includes(`${key}:`), `en sessions locale missing ${key}`);
  }
});

const CTX_LABELS = {
  copyCode: '复制代码',
  quoteCode: '引用代码到输入框',
  wrapOn: '自动换行',
  wrapOff: '取消换行',
  copyCommand: '复制命令',
  copyOutput: '复制输出',
  expand: '展开',
  collapse: '收起',
  stop: '停止',
  copyPath: '复制文件路径',
  mentionPath: '引用为 @ 文件',
  openPath: '在外部打开',
  copyId: '复制完整会话 ID',
  copyContent: '复制派发内容',
  copyMessage: '复制消息',
  quoteMessage: '引用这条消息',
};
const noop = () => {};
const ALL_CALLBACKS = {
  onCopyText: noop,
  onQuoteText: noop,
  onToggleWrap: noop,
  onCopyCommand: noop,
  onCopyOutput: noop,
  onToggleOpen: noop,
  onStop: noop,
  onCopyPath: noop,
  onMentionPath: noop,
  onOpenPath: noop,
  onCopyId: noop,
};
const SELECTION = [{ kind: 'action', id: 'conv-copy', label: '复制', icon: 'copy' }];
const GENERAL = [
  { kind: 'action', id: 'conv-find', label: '查找对话内容', icon: 'search' },
  { kind: 'divider', id: 'conv-more-divider' },
  { kind: 'action', id: 'conv-more-actions', label: '会话操作…', icon: 'more' },
];
const labelsOf = (nodes) => nodes.map((node) => (node.kind === 'divider' ? '|' : node.label));

test('conversation target menu lists each part\'s own entries first (ADR-6)', () => {
  const build = (target, callbacks = ALL_CALLBACKS, selectionItems = []) => buildConversationTargetMenu({
    target, selectionItems, generalItems: GENERAL, labels: CTX_LABELS, callbacks,
  });
  assert.deepEqual(labelsOf(build({ kind: 'code', wrap: false })), ['复制代码', '引用代码到输入框', '自动换行', '|', '查找对话内容', '|', '会话操作…']);
  assert.deepEqual(labelsOf(build({ kind: 'code', wrap: true, open: true })).slice(0, 4), ['复制代码', '引用代码到输入框', '取消换行', '收起']);
  assert.deepEqual(labelsOf(build({ kind: 'tool', open: true })).slice(0, 4), ['复制命令', '复制输出', '收起', '停止']);
  assert.deepEqual(labelsOf(build({ kind: 'terminal', open: false, wrap: true })).slice(0, 5), ['复制命令', '复制输出', '展开', '取消换行', '停止']);
  assert.deepEqual(labelsOf(build({ kind: 'path' })).slice(0, 3), ['复制文件路径', '引用为 @ 文件', '在外部打开']);
  assert.deepEqual(labelsOf(build({ kind: 'agent', open: false })).slice(0, 3), ['复制完整会话 ID', '复制派发内容', '展开']);
  assert.deepEqual(labelsOf(build({ kind: 'message' })).slice(0, 2), ['复制消息', '引用这条消息']);
  const stop = build({ kind: 'terminal' }).find((node) => node.id === 'ctx-stop');
  assert.equal(stop.danger, true);
  assert.deepEqual(stop.dataAttrs, { 'data-acp-ctx-item': 'stop' });
});

test('conversation target menu keeps selection entries on top and never comes out empty', () => {
  const withSelection = buildConversationTargetMenu({
    target: { kind: 'message' }, selectionItems: SELECTION, generalItems: GENERAL, labels: CTX_LABELS, callbacks: ALL_CALLBACKS,
  });
  assert.deepEqual(labelsOf(withSelection), ['复制', '|', '复制消息', '引用这条消息', '|', '查找对话内容', '|', '会话操作…']);

  // Absent callbacks drop their entries: an ended session quotes nothing, an outside path opens nothing.
  const readOnly = buildConversationTargetMenu({
    target: { kind: 'path' }, selectionItems: [], generalItems: GENERAL, labels: CTX_LABELS, callbacks: { onCopyPath: noop },
  });
  assert.deepEqual(labelsOf(readOnly), ['复制文件路径', '|', '查找对话内容', '|', '会话操作…']);

  // No part, or a part with nothing to offer: the menu the conversation always had.
  for (const target of [null, { kind: 'tool' }]) {
    const fallback = buildConversationTargetMenu({ target, selectionItems: [], generalItems: GENERAL, labels: CTX_LABELS, callbacks: {} });
    assert.deepEqual(labelsOf(fallback), ['查找对话内容', '|', '会话操作…']);
  }
  const selectionOnly = buildConversationTargetMenu({ target: null, selectionItems: SELECTION, generalItems: [], labels: CTX_LABELS, callbacks: {} });
  assert.deepEqual(labelsOf(selectionOnly), ['复制']);
});
