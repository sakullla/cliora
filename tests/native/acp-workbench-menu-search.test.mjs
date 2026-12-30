import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildConversationTargetMenu,
  buildSessionRowMenu,
  buildStageMoreMenu,
  computeAnchoredMenuPosition,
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

import {
  handoffParts, handoffText, taskChanges, taskIdentity, taskMatches,
} from '../../src/features/sessions/taskCenterModel.ts';

import { finishCompareCandidates, planRejectedWorktreeCleanup } from '../../src/features/sessions/compare/compareGroupModel.ts';

const STAGE_LABELS = {
  acpHistoryOpen: '历史会话…',
  createSubmenuLabel: '新建与衍生',
  acpNewConversation: '新建对话',
  acpForkConversation: '分叉当前对话',
  acpForkConversationHint: '分叉提示',
  acpNewWithSummary: '携摘要新建',
  acpNewWithSummaryHint: '摘要提示',
  handoffSession: '交接到新会话…',
  acpSideChat: '旁路提问',
  acpSideChatHint: '旁路提示',
  cloneSession: '再开一个',
  restartSession: '重新启动',
  restartHint: '重启提示',
  acpFallbackTerminal: '改用终端启动',
  companionTerminal: '伴随终端',
  companionTerminalShortcut: 'Ctrl+`',
  moreSubmenuLabel: '查看与设置',
  acpExportMarkdown: '导出 Markdown',
  acpDiagnosticsLabel: '诊断信息 (2)',
  acpDiagnosticsBadge: '2 条',
  continueOnMobile: '在手机上继续',
  continueOnMobileHint: '接力二维码提示',
  acpRevokeGrants: '撤销所有会话权限',
  acpDetailView: '显示详细过程',
  acpDetailViewHint: '详细过程提示',
  menuAppearance: '阅读与终端外观',
  menuShortcuts: '键盘快捷键',
  acpPlan: '查看计划',
  interrupt: '发送 Ctrl+C',
  gridLayout: '分屏布局',
  focusMode: '专注模式',
  findLabel: '查找对话内容',
  findShortcut: 'Ctrl+Shift+F',
  closeLabel: '关闭会话',
  closeHint: '关闭提示',
};

const ROW_LABELS = {
  pinLabel: '置顶会话',
  starLabel: '收藏',
  renameSession: '重命名会话',
  archiveLabel: '归档会话',
  openBeside: '与 Codex 并排显示',
  handoffSession: '交接到新会话…',
  moreSubmenuLabel: '更多',
  continueOnMobile: '在手机上继续',
  copyPath: '复制工作目录路径',
  acpExportMarkdown: '导出 Markdown',
  closeLabel: '关闭会话',
  closeHint: '关闭提示',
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

test("task center, comparison cleanup, and workbench workspace guards", () => {
  // comparison cleanup requires matching inspection and completion timestamps freeze at first observation
  (() => {
  const candidate = { id: 'c1', sessionId: 's1', worktreePath: '/repo/wt', startedAt: 100, finishedAt: null };
  const group = { candidates: [candidate, { ...candidate, id: 'c2', sessionId: 's2', worktreePath: '/repo/kept' }] };
  const plan = inspection => planRejectedWorktreeCleanup(group, 'c2', { c1: inspection })[0];
  const inspection = { managed: true, worktreePath: '/repo/wt', cleanAndMerged: true,
    otherRunningSessions: [], dirtyFiles: [], unmergedCommits: [] };
  assert.equal(plan(null).blockedReason, 'inspection_unavailable');
  assert.equal(plan({ ...inspection, worktreePath: '/repo/kept' }).blockedReason, 'inspection_unavailable');
  assert.equal(plan({ ...inspection, otherRunningSessions: ['s1'] }).blockedReason, 'other_sessions_running');
  assert.equal(plan(inspection).blockedReason, null);
  const groups = [group];
  assert.equal(finishCompareCandidates(groups, new Map([['s1', 50]])), groups);
  const observed = finishCompareCandidates(groups, new Map([['s1', 500]]));
  assert.equal(observed[0].candidates[0].finishedAt, 500);
  assert.equal(observed[0].candidates[1].finishedAt, null);
  assert.equal(finishCompareCandidates(observed, new Map([['s1', 1100]])), observed);
  })();

  // task center scopes matching, identity and handoff to the selected visible source
  (() => {
  const item = { kind: 'message', id: 'm1', role: 'agent', text: 'Public update\napi_key=example-secret' };
  const tool = { kind: 'tool', id: 't1', status: 'completed', locations: [], content: [
    { type: 'diff', path: 'lib/sample.ts', newText: 'private diff body' },
  ], rawInput: 'private arguments' };
  const entry = { session: { id: 't' }, tool: 'Tool', hostId: 'local', project: 'Dashboard',
    snapshot: { directory: '/tmp', timeline: [item, tool, { ...item, id: 'm2', role: 'thought', text: 'private reasoning' }] } };
  assert.notEqual(taskIdentity(entry), taskIdentity({ ...entry, hostId: 'ssh' }));
  assert.ok(taskMatches(entry, 'UPDATE'));
  assert.ok(taskMatches(entry, 'sample.ts'));
  assert.ok(taskMatches(entry, 'Dashboard'));
  assert.equal(taskMatches(entry, 'private'), false);
  const parts = handoffParts(entry, 'en', 'Summary');
  assert.deepEqual(parts.map(part => part.id), ['summary', 'message:m1', 'path:lib/sample.ts']);
  assert.doesNotMatch(JSON.stringify(parts), /private|example-secret/);
  assert.doesNotMatch(handoffText('Bearer abc\n{{cliora-secret:abc}}\nhttps://user:pass@host/'), /abc|user:pass/);
  })();

  // language check detection, ActivitySummary, input footer fluff, and solid grid blocks are removed (R1, R8, R11, R12)
  (() => {
  assert.equal(existsSync(new URL('../../src/features/sessions/VerificationSummary.tsx', import.meta.url)), false);
  assert.equal(existsSync(new URL('../../src/features/sessions/VerificationSummary.module.css', import.meta.url)), false);
  assert.equal(existsSync(new URL('../../src/features/sessions/ActivitySummary.tsx', import.meta.url)), false);

  const taskModelSrc = readFileSync(new URL('../../src/features/sessions/taskCenterModel.ts', import.meta.url), 'utf8');
  for (const removed of ['checkKind', 'verificationEvidence', 'reportedCode', 'activityCursor', 'activityAfter']) {
    assert.equal(taskModelSrc.includes(removed), false, `taskCenterModel.ts should not contain ${removed}`);
  }
  assert.deepEqual(
    taskChanges([
      { kind: 'message', id: 'm1', role: 'agent', text: 'Done' },
      { kind: 'tool', id: 't1', toolKind: 'execute', status: 'completed', content: [] },
      { kind: 'tool', id: 't2', toolKind: 'execute', status: 'failed', content: [] },
      { kind: 'tool', id: 't3', toolKind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'src/a.ts' }] },
    ]),
    { files: ['src/a.ts'], failures: 1, replies: 1, commands: 1 },
  );

  // R8: UI language auto-detection and syntax highlighting language mapping remain intact.
  const i18nSrc = readFileSync(new URL('../../src/i18n/index.ts', import.meta.url), 'utf8');
  assert.match(i18nSrc, /detectLanguage/);
  assert.equal(existsSync(new URL('../../src/features/sessions/acp/acpHighlight.ts', import.meta.url)), true);
  assert.equal(existsSync(new URL('../../src/features/sessions/acp/AcpDiff.tsx', import.meta.url)), true);
  assert.equal(existsSync(new URL('../../src-tauri/crates/cliora-core/src/workspace_files.rs', import.meta.url)), true);

  // R11: redundant shortcut footers and draft disclaimers are removed.
  const composerSrc = readFileSync(new URL('../../src/features/sessions/WorkbenchComposer.tsx', import.meta.url), 'utf8');
  const timelineSrc = readFileSync(new URL('../../src/features/sessions/acp/AcpTimeline.tsx', import.meta.url), 'utf8');
  assert.equal(composerSrc.includes('composerFoot'), false);
  assert.equal(composerSrc.includes('composerDraftHint'), false);
  assert.equal(timelineSrc.includes('emptyShortcuts'), false);

  // R12: WorkbenchGridPicker uses wireframe SVG glyphs without popover keyboard hint clutter.
  const gridSrc = readFileSync(new URL('../../src/features/sessions/grid/WorkbenchGrid.tsx', import.meta.url), 'utf8');
  assert.match(gridSrc, /<svg[\s\S]*data-topology-glyph=\{topology\}/);
  assert.equal(gridSrc.includes('gridKeyboardHint'), false);
  })();
});

test("workbench stage, row, and conversation target menus prune dividers and clamp positions", () => {
  // buildStageMoreMenu separates conversation/derive, tools/view-settings, and danger cleanly while removing all duplicates (R13)
  (() => {
  let revoked = 0;
  let toggledCompanion = 0;
  let openedMobile = 0;
  let openedFind = 0;
  let openedHandoff = 0;
  let openedGrid = 0;
  const nodes = buildStageMoreMenu({
    isAcp: true,
    acpIsLive: true,
    declaredList: true,
    declaredFork: true,
    diagnosticsCount: 2,
    grantsCount: 2,
    running: true,
    busy: false,
    isRemote: false,
    canHandoff: true,
    detailView: true,
    findOpen: true,
    canCompanionTerminal: true,
    companionOpen: true,
    canContinueOnMobile: true,
    finishedPlan: '3/3',
    gridLayout: { badge: '2', panes: '2 个窗格', hint: '' },
    labels: STAGE_LABELS,
    callbacks: {
      onGridLayout: () => { openedGrid += 1; },
      onRevokeGrants: () => { revoked += 1; },
      onFind: () => { openedFind += 1; },
      onToggleCompanionTerminal: () => { toggledCompanion += 1; },
      onContinueOnMobile: () => { openedMobile += 1; },
      onHandoff: () => { openedHandoff += 1; },
    },
  });

  const submenus = nodes.filter((node) => node.kind === 'submenu');
  assert.deepEqual(submenus.map((s) => s.id), ['stage-create-submenu', 'stage-more-submenu']);
  assert.ok(nodes.some((node) => node.kind === 'divider'));
  // Everything a conversation can offer at once still fits level 1.
  assert.equal(countTopLevelEntries(nodes), 9);
  const icons = nodes.filter((node) => node.kind !== 'divider').map((node) => node.icon);
  assert.equal(new Set(icons).size, icons.length);

  const allActions = flattenMenuActions(nodes);
  const byId = new Map(allActions.map((item) => [item.id, item]));

  assert.equal(byId.get('find-session')?.dataAttrs?.['data-stage-menu-find'], '');
  assert.equal(byId.get('find-session')?.checked, true);
  assert.equal(byId.get('find-session')?.shortcut, 'Ctrl+Shift+F');
  byId.get('find-session')?.onSelect?.();
  assert.equal(openedFind, 1);

  assert.equal(byId.has('stage-open-ide'), false);
  assert.equal(allActions.some((item) => item.dataAttrs && 'data-stage-menu-ide' in item.dataAttrs), false);

  assert.equal(byId.get('companion-terminal')?.dataAttrs?.['data-stage-menu-companion'], '');
  assert.equal(byId.get('companion-terminal')?.checked, true);
  assert.equal(byId.get('companion-terminal')?.shortcut, 'Ctrl+`');
  byId.get('companion-terminal')?.onSelect?.();
  assert.equal(toggledCompanion, 1);

  const grid = byId.get('grid-layout');
  assert.deepEqual([grid?.badge, grid?.ariaDescription, grid?.detail, grid?.title], ['2', '2 个窗格', undefined, undefined]);
  grid?.onSelect?.();
  assert.equal(openedGrid, 1);

  assert.equal(byId.get('mobile-handoff')?.dataAttrs?.['data-stage-menu-mobile'], '');
  byId.get('mobile-handoff')?.onSelect?.();
  assert.equal(openedMobile, 1);

  assert.equal(byId.get('task-handoff')?.dataAttrs?.['data-stage-menu-handoff'], '');
  byId.get('task-handoff')?.onSelect?.();
  assert.equal(openedHandoff, 1);

  assert.equal(byId.get('acp-history')?.dataAttrs?.['data-acp-menu-history'], '');
  assert.equal(byId.get('acp-fork')?.dataAttrs?.['data-acp-menu-fork'], '');
  assert.equal(byId.get('acp-export')?.dataAttrs?.['data-acp-menu-export'], '');
  assert.equal(byId.get('acp-diagnostics')?.dataAttrs?.['data-acp-menu-diagnostics'], '');
  assert.equal(byId.get('acp-diagnostics')?.badge, '2 条');
  assert.equal(byId.get('acp-revoke-grants')?.dataAttrs?.['data-acp-menu-revoke-grants'], '');
  assert.equal(byId.get('acp-revoke-grants')?.badge, 2);
  byId.get('acp-revoke-grants')?.onSelect?.();
  assert.equal(revoked, 1);

  assert.equal(byId.get('appearance')?.dataAttrs?.['data-workbench-menu-appearance'], '');
  assert.equal(byId.get('shortcuts')?.dataAttrs?.['data-workbench-menu-shortcuts'], '');
  assert.equal(byId.get('close-session')?.dataAttrs?.['data-acp-menu-close'], '');
  assert.equal(byId.get('close-session')?.danger, true);

  // Obsolete & duplicate actions (owned by top bar, inspector, rail menu, or composer) must not appear.
  for (const removed of [
    'stage-open-ide', 'stage-split', 'global-inbox', 'acp-outline', 'task-changes', 'worktree-setup',
    'copy-path', 'open-folder', 'pin-session', 'rename-session', 'archive-session',
    'clone-beside', 'review-mark', 'collapse-session', 'acp-auto-approve', 'acp-delete-history', 'acp-end-turn', 'task-usage',
  ]) {
    assert.equal(byId.has(removed), false, `${removed} must not appear in stage More menu`);
  }
  })();

  // buildStageMoreMenu omits ACP-only & unavailable entries for terminal & remote sessions cleanly
  (() => {
  const terminalNodes = buildStageMoreMenu({
    isAcp: false,
    acpIsLive: false,
    declaredList: false,
    declaredFork: false,
    diagnosticsCount: 0,
    running: true,
    busy: false,
    isRemote: false,
    canHandoff: false,
    canInterrupt: true,
    canCompanionTerminal: true,
    gridLayout: { badge: '1/4', panes: '当前显示 1 个窗格，共 4 个', hint: '窗口较窄', collapsed: true },
    labels: STAGE_LABELS,
  });

  // Single-item create submenu promotes terminal-clone cleanly; only View & settings stays as a submenu.
  assert.equal(terminalNodes.filter((node) => node.kind === 'submenu').length, 1);
  assert.ok(countTopLevelEntries(terminalNodes) <= 8);
  const topIds = terminalNodes.filter((node) => node.kind !== 'divider').map((node) => node.id);
  assert.ok(topIds.includes('find-session'));
  assert.ok(topIds.includes('terminal-clone'));
  assert.ok(topIds.includes('stage-more-submenu'));
  const terminalActionIds = new Set(flattenMenuActions(terminalNodes).map((a) => a.id));
  assert.ok(terminalActionIds.has('terminal-interrupt'));
  // The quick input has its own button in the title bar and is not repeated here.
  assert.ok(!terminalActionIds.has('quick-input'));
  const collapsed = flattenMenuActions(terminalNodes).find((action) => action.id === 'grid-layout');
  assert.deepEqual([collapsed?.badge, collapsed?.detail], ['1/4', '窗口较窄']);
  assert.ok(!terminalActionIds.has('acp-diagnostics'));
  assert.ok(!terminalActionIds.has('acp-revoke-grants'));
  assert.ok(!terminalActionIds.has('worktree-setup'));

  const remoteAcpNodes = buildStageMoreMenu({
    isAcp: true,
    acpIsLive: true,
    declaredList: false,
    declaredFork: false,
    diagnosticsCount: 0,
    grantsCount: 0,
    running: true,
    busy: false,
    isRemote: true,
    canHandoff: true,
    labels: STAGE_LABELS,
  });
  const remoteActions = flattenMenuActions(remoteAcpNodes);
  assert.ok(remoteActions.some((action) => action.id === 'acp-summary' && action.dataAttrs?.['data-acp-menu-summary'] === ''));
  assert.ok(!remoteActions.some((action) => action.id === 'acp-fork'));
  // One session and no split: there is no layout to choose.
  assert.ok(!remoteActions.some((action) => action.id === 'grid-layout'));
  assert.ok(!remoteActions.some((action) => action.id === 'acp-revoke-grants'));
  })();

  // pruneMenuNodes strips redundant dividers and recursively promotes single-item submenus
  (() => {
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
  })();

  // buildSessionRowMenu focuses strictly on organize, collaboration/flow (with lightweight More submenu), and close (R13)
  (() => {
  const nodes = buildSessionRowMenu({
    isAcp: true,
    busy: false,
    hasDirectory: true,
    pinned: false,
    starred: true,
    archived: false,
    canOpenBeside: true,
    canHandoff: true,
    labels: ROW_LABELS,
  });

  const submenus = nodes.filter((node) => node.kind === 'submenu');
  assert.equal(submenus.length, 1);
  assert.equal(submenus[0].id, 'row-more-submenu');

  const topIds = nodes.filter((node) => node.kind !== 'divider').map((node) => node.id);
  for (const id of ['pin-session', 'star-session', 'rename-session', 'archive-session', 'open-beside', 'task-handoff', 'row-more-submenu', 'close-session']) {
    assert.ok(topIds.includes(id), `expected ${id} at top level`);
  }
  const allIds = new Set(flattenMenuActions(nodes).map((a) => a.id));
  for (const id of ['continue-on-mobile', 'copy-path', 'acp-export']) {
    assert.ok(allIds.has(id), `expected ${id} inside row More submenu`);
  }
  for (const removed of [
    'acp-history', 'acp-fork', 'acp-summary', 'acp-new-conversation', 'clone-beside',
    'acp-fallback-terminal', 'acp-diagnostics', 'worktree-setup', 'acp-end-turn',
    'review-mark', 'collapse-session', 'peek-session', 'acp-detail-view',
  ]) {
    assert.ok(!allIds.has(removed), `removed entry ${removed} should not be present`);
  }
  })();

  // computeRootMenuPosition & computeSubmenuPosition flip left at right edge and clamp cleanly for 720px and 1360px
  (() => {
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

  const railRoot = { left: 200, top: 100, right: 420, bottom: 380, width: 220, height: 280 };
  const railParent = { left: 204, top: 220, right: 416, bottom: 250, width: 212, height: 30 };
  const railSub = computeSubmenuPosition(railParent, { width: 210, height: 160 }, { width: 1360, height: 800 }, { rootRect: railRoot });
  assert.equal(railSub.side, 'right');
  assert.equal(railSub.left, 424);

  const bottomParent = { left: 204, top: 580, right: 416, bottom: 610, width: 212, height: 30 };
  const bottomSub = computeSubmenuPosition(bottomParent, { width: 210, height: 220 }, { width: 1360, height: 640 }, { rootRect: railRoot });
  assert.ok(bottomSub.top >= 8);
  assert.ok(bottomSub.top + 220 <= 640 - 8);
  })();

  // conversation target menu lists each part\
  (() => {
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
  })();

  // conversation target menu keeps selection entries on top and never comes out empty
  (() => {
  const withSelection = buildConversationTargetMenu({
    target: { kind: 'message' }, selectionItems: SELECTION, generalItems: GENERAL, labels: CTX_LABELS, callbacks: ALL_CALLBACKS,
  });
  assert.deepEqual(labelsOf(withSelection), ['复制', '|', '复制消息', '引用这条消息', '|', '查找对话内容', '|', '会话操作…']);

  const readOnly = buildConversationTargetMenu({
    target: { kind: 'path' }, selectionItems: [], generalItems: GENERAL, labels: CTX_LABELS, callbacks: { onCopyPath: noop },
  });
  assert.deepEqual(labelsOf(readOnly), ['复制文件路径', '|', '查找对话内容', '|', '会话操作…']);

  for (const target of [null, { kind: 'tool' }]) {
    const fallback = buildConversationTargetMenu({ target, selectionItems: [], generalItems: GENERAL, labels: CTX_LABELS, callbacks: {} });
    assert.deepEqual(labelsOf(fallback), ['查找对话内容', '|', '会话操作…']);
  }
  const selectionOnly = buildConversationTargetMenu({ target: null, selectionItems: SELECTION, generalItems: [], labels: CTX_LABELS, callbacks: {} });
  assert.deepEqual(labelsOf(selectionOnly), ['复制']);
  })();
});

test("ACP timeline and cross-session search handle replay suppression, metacharacters, and secret redaction", () => {
  // Find skips replies suppressed on replay but keeps the same reply in a later round
  (() => {
  const reply = 'The desktop startup check has finished.';
  const snapshot = makeSnapshot('one', [
    userMsg('u1', 'Check the application'),
    agentMsg('a1', reply),
    agentMsg('a2', reply),
    agentMsg('a3', 'Ready.'),
    agentMsg('a4', reply),
    userMsg('u2', 'Check again'),
    agentMsg('a5', reply),
  ]);
  const single = searchAcpTimeline(snapshot, 'startup');
  const all = searchOpenAcpSessions([
    { sessionId: 'one', title: 'Test', toolId: 'test', toolName: 'Test', projectId: null, directory: '/work', snapshot },
  ], 'startup');
  assert.deepEqual(single.map(hit => hit.itemId), ['a1', 'a5']);
  assert.equal(all.totalMatches, 2);
  assert.deepEqual(all.groups[0].matches.map(hit => hit.itemId), ['a1', 'a5']);
  })();

  // searchOpenAcpSessions searches across multiple open ACP conversations, orders active first, and matches searchAcpTimeline indices
  (() => {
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
  assert.deepEqual(result.groups.map((group) => group.sessionId), ['sess-c', 'sess-a']);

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
  })();

  // searchOpenAcpSessions safely handles empty queries, regex metacharacters, secret placeholders, and truncation caps
  (() => {
  const secretToken = '{{cliora-secret:12345678-1234-4123-8123-123456789abc}}';
  const longPrefix = 'A'.repeat(90);
  const longSuffix = 'B'.repeat(90);
  const secretMsg = `${longPrefix} token=${secretToken} needle ${longSuffix}`;
  const regexMsg = 'Match literal [a-z]+(foo|bar)*?$\\ accurately';

  const snap = makeSnapshot('sess-sec', [
    userMsg('u-sec', secretMsg),
    agentMsg('a-re', regexMsg),
  ]);

  const empty = searchOpenAcpSessions(
    [{ sessionId: 'sess-sec', title: 'Sec', toolId: 'codex', toolName: 'Codex', projectId: null, directory: '/s', snapshot: snap }],
    '   ',
  );
  assert.equal(empty.totalMatches, 0);
  assert.equal(empty.groups.length, 0);

  const regexHit = searchOpenAcpSessions(
    [{ sessionId: 'sess-sec', title: 'Sec', toolId: 'codex', toolName: 'Codex', projectId: null, directory: '/s', snapshot: snap }],
    '[a-z]+(foo|bar)*?$\\',
  );
  assert.equal(regexHit.totalMatches, 1);
  assert.equal(regexHit.groups[0].matches[0].itemId, 'a-re');

  const excerpt = buildSearchSnippet(secretMsg, secretMsg.indexOf('needle'), 'needle'.length, 20);
  assert.ok(excerpt.snippet.includes(secretToken), `expected intact secret placeholder in snippet: ${excerpt.snippet}`);
  assert.equal(
    excerpt.snippet.slice(excerpt.matchStart, excerpt.matchStart + excerpt.matchLength),
    'needle',
  );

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
  })();
});

test("draft-only prefill and opened menu geometry stability", () => {
  // a draft-only prefill ends with the launcher and an opened menu keeps its box while it updates
  (() => {
  const workbenchSrc = readFileSync(new URL('../../src/features/sessions/SessionWorkbench.tsx', import.meta.url), 'utf8');
  const menuSrc = readFileSync(new URL('../../src/features/sessions/WorkbenchMenu.tsx', import.meta.url), 'utf8');
  assert.match(workbenchSrc, /prefillDraftOnly:\s*!!options\?\.prefillDraft/);
  assert.match(workbenchSrc, /if \(!newDialogOpen \|\| !launcherOpen\) dialogPrefillDraftOnly\.current = false;/);
  assert.doesNotMatch(menuSrc, /setRootBox\(\s*null\s*\)/);
  assert.match(menuSrc, /setRootBox\(\(prev\)\s*=>/);
  })();
});

test('a menu that belongs to a button opens beside it, never over it, and stays in the window', () => {
  const rect = (left, top) => ({ left, top, right: left + 30, bottom: top + 30, width: 30, height: 30 });
  const viewport = { width: 720, height: 860 };
  const size = { width: 260, height: 220 };
  // Room below; a card at the end of the window opens upward; a button on the right aligns its end.
  assert.deepEqual(computeAnchoredMenuPosition(rect(40, 100), size, viewport), { left: 40, top: 134 });
  assert.deepEqual(computeAnchoredMenuPosition(rect(290, 808), size, viewport), { left: 290, top: 584 });
  assert.deepEqual(computeAnchoredMenuPosition(rect(650, 90), size, viewport), { left: 420, top: 124 });
  assert.deepEqual(computeAnchoredMenuPosition(rect(700, 300), { width: 260, height: 840 }, viewport), { left: 452, top: 12 });
});

test('a finished plan is offered in the stage menu, and only then', () => {
  const base = { isAcp: true, acpIsLive: true, declaredList: true, declaredFork: true, diagnosticsCount: 0, running: true, busy: false,
    findOpen: false, canCompanionTerminal: true, focusMode: false, labels: { ...STAGE_LABELS, acpPlan: '查看计划' } };
  const entry = nodes => nodes.find(node => node.id === 'acp-plan');
  const nodes = buildStageMoreMenu({ ...base, finishedPlan: '3/3' });
  assert.equal(entry(nodes)?.badge, '3/3');
  assert.ok(countTopLevelEntries(nodes) <= 8);
  assert.equal(entry(buildStageMoreMenu(base)), undefined);
  assert.equal(entry(buildStageMoreMenu({ ...base, isAcp: false, finishedPlan: '3/3' })), undefined);
});
