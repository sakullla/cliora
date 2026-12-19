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

import {
  activityAfter, activityCursor, handoffParts, handoffText, taskChanges, taskIdentity, taskMatches,
  verificationEvidence,
} from '../../src/features/sessions/taskCenterModel.ts';

import { finishCompareCandidates, planRejectedWorktreeCleanup } from '../../src/features/sessions/compare/compareGroupModel.ts';

test('comparison cleanup requires matching inspection and completion timestamps freeze at first observation', () => {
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
});

test('task center scopes matching, identity and handoff to the selected visible source', () => {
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
});

test('return summary tracks in-place tool/stream updates and excludes reloaded or unrelated history', () => {
  const tool = { kind: 'tool', id: 't', toolKind: 'execute', status: 'in_progress', content: [] };
  const message = { kind: 'message', id: 'm', role: 'agent', text: 'Hello' };
  const cursor = activityCursor({ id: 'a', timeline: [tool, message] });
  const timeline = [{ ...message, id: 'history' }, { ...tool, status: 'failed' }, { ...message, text: 'Hello again' }];
  assert.deepEqual(taskChanges(activityAfter({ id: 'a', timeline }, cursor)), { failures: 1, replies: 1, commands: 0, files: [] });
  assert.deepEqual(activityAfter({ id: 'b', timeline }, cursor), []);
  assert.deepEqual(activityAfter({ id: 'a', timeline: [timeline[0]] }, cursor), []);
});

test('verification requires a check command and actual exit evidence, never prose or tool completion', () => {
  const call = (command, text = '', overrides = {}) => ({
    kind: 'tool', toolKind: 'execute', status: 'completed', id: 's1', title: 'Run npm test',
    rawInput: JSON.stringify({ command }), content: [{ type: 'text', text }], ...overrides,
  });
  const evidence = (...timeline) => verificationEvidence({ timeline, terminals: [] });
  assert.equal(verificationEvidence(null).state, 'unknown');
  assert.equal(evidence({ kind: 'notice', code: 'trimmed' }).state, 'unknown');
  assert.equal(evidence({ kind: 'message', role: 'agent', text: 'Tests passed' },
    ...['pwd', 'git status', 'echo npm test', 'npm test --help'].map(cmd =>
      call(cmd, 'Exit code: 0'))).state, 'notRun');
  assert.equal(evidence(call('npm test || true', 'Exit code: 0')).state, 'unknown');
  assert.equal(evidence(call('npm test', 'Exit code: 0', { rawInput: '{"command":"npm test…' })).state, 'unknown');
  assert.equal(evidence(call('echo hello', 'Exit code: 0', { rawInput: '"echo npm test"' })).state, 'notRun');
  assert.equal(evidence(call('npm test', '', { status: 'pending' })).state, 'notRun');
  assert.equal(evidence(call('npm test', 'all tests passed')).state, 'unknown');
  assert.equal(evidence(call('npm test', 'Exit code: 0', { status: 'cancelled' })).state, 'unknown');
  assert.equal(evidence(call('npm test', '', { status: 'failed' })).state, 'failed');
  const failed = call('cargo test --lib', 'Command exited with code 17.\nCommand output:\nOK');
  const passed = call('cargo test --lib', 'Exit code: 0', { id: 's2' });
  const result = evidence(failed);
  assert.equal(result.state, 'failed');
  assert.deepEqual(result.checks.map(row => [row.command, row.exitCode, row.itemId]), [['cargo test --lib', 17, 's1']]);
  assert.equal(evidence(failed, passed).state, 'passed');
  assert.equal(evidence({ ...failed, subagent: 'api' }, { ...passed, subagent: 'web' }).state, 'failed');
  assert.equal(evidence({ ...failed, rawInput: '{"command":"cargo test --lib","cwd":"/api"}' },
    { ...passed, rawInput: '{"command":"cargo test --lib","cwd":"/web"}' }).state, 'failed');
  assert.equal(evidence(failed, call('npm test', 'Exit status: 0')).state, 'failed');
  assert.equal(evidence(passed, { kind: 'tool', toolKind: 'edit', content: [] }).state, 'unknown');
  const edit = { kind: 'tool', toolKind: 'edit', content: [] };
  const lint = call('npm run lint', 'Exit code: 0');
  const staleFailure = evidence(failed, edit, lint);
  assert.equal(staleFailure.state, 'failed');
  assert.equal(staleFailure.stale, true);
  assert.equal(evidence(failed, edit, lint, { ...passed, subagent: 'other' }).stale, true);
  assert.equal(evidence(failed, edit, lint, passed).state, 'passed');
  assert.equal(evidence(failed, edit, lint, passed).stale, false);
  assert.equal(evidence(passed, edit, lint).state, 'unknown');
  const compile = 'tsc --ignoreConfig --showConfig false --noEmit --noResolve --skipLibCheck missing-fixture-0221.ts';
  const actualFailure = evidence(call(compile, 'Exit code: 2'), lint);
  assert.equal(actualFailure.state, 'failed');
  assert.equal(actualFailure.checks[0].exitCode, 2);
  assert.equal(evidence(call(compile, 'Exit code: 0')).state, 'passed');
  assert.equal(evidence(call('npx tsc --showConfig true', 'Exit code: 0')).state, 'notRun');
  assert.equal(evidence(call('npx tsc --showConfig', 'Exit code: 2'), lint).state, 'unknown');
  for (const cmd of ['npx tsc --showConfig', 'tsc --listFilesOnly', 'tsc -b --dry',
    'npx vitest list', 'jest --showConfig', 'go test -list=.', 'pytest --fixtures',
    'go test -n ./...', 'make test -n', 'make check -ns', 'make test --just-print']) {
    assert.equal(evidence(call(cmd, 'Exit code: 0')).state, 'notRun', cmd);
  }
  for (const cmd of ['npx tsc --noEmit', 'npx vitest run', 'go test ./...', 'make test', 'pytest -v', 'pytest -n 2']) {
    assert.equal(evidence(call(cmd, 'Exit code: 0')).state, 'passed', cmd);
  }
  assert.equal(evidence(call('npm run test:unit', 'Exit code: 0')).state, 'passed');
  assert.doesNotMatch(JSON.stringify(evidence(call('npm test --token=synthetic_value'))), /synthetic_value/);
});

test('verification links terminal exits to the exact tool and confines turn and away summaries to their sources', () => {
  const tool = { kind: 'tool', id: 's1', toolKind: 'execute', title: '运行 cargo test',
    status: 'completed', content: [{ type: 'terminal', terminalId: 't' }] };
  const snapshot = { timeline: [tool], terminals: [
    { terminalId: 'unrelated', command: 'npm test', exitStatus: { exitCode: 0 } },
    { terminalId: 't', command: 'node --test', exitStatus: null },
  ] };
  assert.equal(verificationEvidence(snapshot).state, 'unknown');
  assert.equal(verificationEvidence({ timeline: [tool], terminals: [] }).state, 'unknown');
  snapshot.terminals[1].exitStatus = { signal: 'SIGTERM', exitCode: null };
  assert.equal(verificationEvidence(snapshot).state, 'failed');
  snapshot.terminals[1].exitStatus = { signal: null, exitCode: 0 };
  const result = verificationEvidence(snapshot);
  assert.equal(result.state, 'passed');
  assert.equal(result.checks[0].command, 'node --test');
  assert.equal(result.checks[0].itemId, 's1');
  const second = { ...tool, id: 's2', content: [{ type: 'terminal', terminalId: 't2' }] };
  const retry = (cwd, subagent) => verificationEvidence({ timeline: [tool, second], terminals: [
    { terminalId: 't', command: 'npm test', cwd: '/repo/api', subagent: 'worker', exitStatus: { exitCode: 1 } },
    { terminalId: 't2', command: 'npm test', cwd, subagent, exitStatus: { exitCode: 0 } },
  ] }).state;
  assert.equal(retry('/repo/web', 'worker'), 'failed');
  assert.equal(retry('/repo/api', 'other'), 'failed');
  assert.equal(retry('/repo/api', 'worker'), 'passed');
  assert.equal(verificationEvidence(snapshot, new Set(['s2'])).state, 'notRun');
});

const STAGE_LABELS = {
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
  acpRevokeGrants: '撤销所有会话权限',
  acpDeleteHistory: '删除历史会话…',
  acpDeleteHistoryHint: '删除历史提示',
  taskChanges: '在 Twiglane 中查看改动',
  reviewHint: '改动提示',
  openFolder: '打开所在文件夹',
  copyPath: '复制工作目录路径',
  worktreeSetupOpen: '管理工作树…',
  renameSession: '重命名会话',
  pinLabel: '置顶会话',
  menuAppearance: '阅读与终端外观',
  menuShortcuts: '键盘快捷键',
  acpEndTurn: '结束本轮',
  acpEndTurnHint: '结束本轮提示',
  findLabel: '查找对话内容',
  findShortcut: 'Ctrl+Shift+F',
  openInIde: '在 IDE 打开',
  companionTerminal: '切换伴随终端',
  companionTerminalShortcut: 'Ctrl+`',
  acpOutline: '大纲',
  acpOutlineShortcut: 'Ctrl+Shift+E',
  splitView: '分屏',
  splitViewShortcut: 'Ctrl+Shift+D',
  continueOnMobile: '在手机上继续',
  continueOnMobileHint: '接力二维码提示',
  globalInbox: '全局待办',
  globalInboxShortcut: 'Ctrl+Shift+I',
  closeLabel: '关闭会话',
  closeHint: '关闭提示',
};

const ROW_LABELS = {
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
  acpRevokeGrants: STAGE_LABELS.acpRevokeGrants,
  acpDeleteHistory: STAGE_LABELS.acpDeleteHistory,
  acpDeleteHistoryHint: STAGE_LABELS.acpDeleteHistoryHint,
  openFolder: STAGE_LABELS.openFolder,
  copyPath: STAGE_LABELS.copyPath,
  worktreeSetupOpen: STAGE_LABELS.worktreeSetupOpen,
  renameSession: STAGE_LABELS.renameSession,
  pinLabel: STAGE_LABELS.pinLabel,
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

test('buildStageMoreMenu produces a tiered <=8 level-1 menu with a More submenu, includes folded stage tools & revoke-grants, and removes duplicates (R3, R7)', () => {
  let revoked = 0;
  let openedIde = 0;
  let toggledCompanion = 0;
  let toggledOutline = 0;
  let toggledSplit = 0;
  let openedMobile = 0;
  let openedFind = 0;
  let openedInbox = 0;
  const nodes = buildStageMoreMenu({
    isAcp: true,
    acpIsLive: true,
    declaredList: true,
    declaredFork: true,
    canDeleteHistory: true,
    turnInFlight: true,
    diagnosticsCount: 2,
    grantsCount: 2,
    running: true,
    busy: false,
    reviewBusy: false,
    hasDirectory: true,
    hasLocalProject: true,
    isRemote: false,
    worktreeCount: 3,
    pinned: true,
    archived: false,
    findOpen: true,
    canOpenInIde: true,
    canCompanionTerminal: true,
    companionOpen: true,
    outlineOpen: false,
    showSplit: true,
    splitActive: true,
    splitDisabled: false,
    canContinueOnMobile: true,
    inboxCount: 2,
    labels: { ...STAGE_LABELS, archiveLabel: '归档会话', moreSubmenuLabel: '更多' },
    callbacks: {
      onRevokeGrants: () => { revoked += 1; },
      onFind: () => { openedFind += 1; },
      onOpenInIde: () => { openedIde += 1; },
      onToggleCompanionTerminal: () => { toggledCompanion += 1; },
      onToggleOutline: () => { toggledOutline += 1; },
      onToggleSplit: () => { toggledSplit += 1; },
      onContinueOnMobile: () => { openedMobile += 1; },
      onOpenInbox: () => { openedInbox += 1; },
    },
  });

  // Compact level 1 (<= 8 entries) with exactly one "More" submenu for secondary items.
  const submenus = nodes.filter((node) => node.kind === 'submenu');
  assert.equal(submenus.length, 1);
  assert.equal(submenus[0].id, 'stage-more-submenu');
  assert.ok(nodes.some((node) => node.kind === 'divider'));
  assert.ok(countTopLevelEntries(nodes) <= 8);

  const allActions = flattenMenuActions(nodes);
  const byId = new Map(allActions.map((item) => [item.id, item]));

  assert.equal(byId.get('find-session')?.dataAttrs?.['data-stage-menu-find'], '');
  assert.equal(byId.get('find-session')?.checked, true);
  assert.equal(byId.get('find-session')?.shortcut, 'Ctrl+Shift+F');
  byId.get('find-session')?.onSelect?.();
  assert.equal(openedFind, 1);

  assert.equal(byId.get('stage-open-ide')?.dataAttrs?.['data-stage-menu-ide'], '');
  byId.get('stage-open-ide')?.onSelect?.();
  assert.equal(openedIde, 1);

  assert.equal(byId.get('companion-terminal')?.dataAttrs?.['data-stage-menu-companion'], '');
  assert.equal(byId.get('companion-terminal')?.checked, true);
  assert.equal(byId.get('companion-terminal')?.shortcut, 'Ctrl+`');
  byId.get('companion-terminal')?.onSelect?.();
  assert.equal(toggledCompanion, 1);

  assert.equal(byId.get('acp-outline')?.dataAttrs?.['data-stage-menu-outline'], '');
  assert.equal(byId.get('acp-outline')?.shortcut, 'Ctrl+Shift+E');
  byId.get('acp-outline')?.onSelect?.();
  assert.equal(toggledOutline, 1);

  assert.equal(byId.get('stage-split')?.dataAttrs?.['data-stage-menu-split'], '');
  assert.equal(byId.get('stage-split')?.checked, true);
  assert.equal(byId.get('stage-split')?.shortcut, 'Ctrl+Shift+D');
  byId.get('stage-split')?.onSelect?.();
  assert.equal(toggledSplit, 1);

  assert.equal(byId.get('mobile-handoff')?.dataAttrs?.['data-stage-menu-mobile'], '');
  byId.get('mobile-handoff')?.onSelect?.();
  assert.equal(openedMobile, 1);

  assert.equal(byId.get('global-inbox')?.dataAttrs?.['data-stage-menu-inbox'], '');
  assert.equal(byId.get('global-inbox')?.icon, 'bell');
  assert.equal(byId.get('global-inbox')?.shortcut, 'Ctrl+Shift+I');
  assert.equal(byId.get('global-inbox')?.badge, 2);
  byId.get('global-inbox')?.onSelect?.();
  assert.equal(openedInbox, 1);

  assert.equal(byId.get('task-changes')?.dataAttrs?.['data-stage-menu-twiglane'], '');

  assert.equal(byId.get('acp-history')?.dataAttrs?.['data-acp-menu-history'], '');
  assert.equal(byId.get('acp-fork')?.dataAttrs?.['data-acp-menu-fork'], '');
  assert.equal(byId.get('acp-export')?.dataAttrs?.['data-acp-menu-export'], '');
  assert.equal(byId.get('acp-diagnostics')?.dataAttrs?.['data-acp-menu-diagnostics'], '');
  assert.equal(byId.get('acp-diagnostics')?.badge, '2 条');
  assert.equal(byId.get('acp-revoke-grants')?.dataAttrs?.['data-acp-menu-revoke-grants'], '');
  assert.equal(byId.get('acp-revoke-grants')?.badge, 2);
  byId.get('acp-revoke-grants')?.onSelect?.();
  assert.equal(revoked, 1);

  assert.equal(byId.get('rename-session')?.dataAttrs?.['data-session-menu-rename'], '');
  assert.equal(byId.get('archive-session')?.dataAttrs?.['data-session-menu-archive'], '');
  assert.equal(byId.get('appearance')?.dataAttrs?.['data-workbench-menu-appearance'], '');
  assert.equal(byId.get('shortcuts')?.dataAttrs?.['data-workbench-menu-shortcuts'], '');
  assert.equal(byId.get('close-session')?.dataAttrs?.['data-acp-menu-close'], '');
  assert.equal(byId.get('close-session')?.danger, true);
  assert.equal(byId.get('pin-session')?.checked, true);

  // Obsolete & duplicate actions (owned by composer/history dialog) must not appear.
  for (const removed of ['review-mark', 'collapse-session', 'acp-auto-approve', 'acp-delete-history', 'acp-end-turn']) {
    assert.equal(byId.has(removed), false, `${removed} must not appear in stage More menu`);
  }
});

test('buildStageMoreMenu omits ACP-only & unavailable entries for terminal & remote sessions cleanly', () => {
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
    labels: { ...STAGE_LABELS, archiveLabel: '归档会话', moreSubmenuLabel: '更多' },
  });

  assert.equal(terminalNodes.filter((node) => node.kind === 'submenu').length, 1);
  assert.ok(countTopLevelEntries(terminalNodes) <= 8);
  const topIds = terminalNodes.filter((node) => node.kind !== 'divider').map((node) => node.id);
  assert.ok(topIds.includes('terminal-clone'));
  assert.ok(topIds.includes('worktree-setup'));
  assert.ok(topIds.includes('archive-session'));
  assert.ok(topIds.includes('stage-more-submenu'));
  const terminalActionIds = new Set(flattenMenuActions(terminalNodes).map((a) => a.id));
  assert.ok(!terminalActionIds.has('acp-diagnostics'));
  assert.ok(!terminalActionIds.has('acp-revoke-grants'));

  const remoteAcpNodes = buildStageMoreMenu({
    isAcp: true,
    acpIsLive: true,
    declaredList: false,
    declaredFork: false,
    canDeleteHistory: false,
    turnInFlight: false,
    diagnosticsCount: 0,
    grantsCount: 0,
    running: true,
    busy: false,
    reviewBusy: false,
    hasDirectory: false,
    hasLocalProject: false,
    isRemote: true,
    worktreeCount: 0,
    pinned: false,
    labels: STAGE_LABELS,
  });
  const remoteActions = flattenMenuActions(remoteAcpNodes);
  assert.ok(remoteActions.some((action) => action.id === 'acp-summary' && action.dataAttrs?.['data-acp-menu-summary'] === ''));
  assert.ok(!remoteActions.some((action) => action.id === 'acp-fork'));
  assert.ok(!remoteActions.some((action) => action.id === 'acp-revoke-grants'));
  assert.ok(!remoteActions.some((action) => action.id === 'open-folder'));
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

test('buildSessionRowMenu stays completely flat and removes obsolete peek, review-mark, and collapse entries', () => {
  const nodes = buildSessionRowMenu({
    isAcp: true,
    acpIsLive: true,
    declaredList: true,
    declaredFork: false,
    canDeleteHistory: false,
    turnInFlight: false,
    diagnosticsCount: 1,
    grantsCount: 1,
    running: true,
    busy: false,
    hasDirectory: true,
    hasLocalProject: false,
    isRemote: true,
    worktreeCount: 0,
    pinned: false,
    canOpenBeside: true,
    labels: ROW_LABELS,
  });

  assert.equal(nodes.filter((node) => node.kind === 'submenu').length, 0);
  const topIds = nodes.filter((node) => node.kind !== 'divider').map((node) => node.id);
  for (const id of ['pin-session', 'rename-session', 'open-beside', 'copy-path', 'acp-revoke-grants', 'close-session']) {
    assert.ok(topIds.includes(id), `expected ${id} at top level`);
  }
  for (const removed of ['review-mark', 'collapse-session', 'peek-session', 'acp-detail-view']) {
    assert.ok(!topIds.includes(removed), `removed entry ${removed} should not be present`);
  }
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

  const railRoot = { left: 200, top: 100, right: 420, bottom: 380, width: 220, height: 280 };
  const railParent = { left: 204, top: 220, right: 416, bottom: 250, width: 212, height: 30 };
  const railSub = computeSubmenuPosition(railParent, { width: 210, height: 160 }, { width: 1360, height: 800 }, { rootRect: railRoot });
  assert.equal(railSub.side, 'right');
  assert.equal(railSub.left, 424);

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
});

test('SessionWorkbench & App wire flattened WorkbenchMenu, fork/summary prefill, revoke-grants, and remove obsolete peek/cross-find', () => {
  const workbenchSrc = readFileSync(new URL('../../src/features/sessions/SessionWorkbench.tsx', import.meta.url), 'utf8');
  const menuSrc = readFileSync(new URL('../../src/features/sessions/WorkbenchMenu.tsx', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  const zhSrc = readFileSync(new URL('../../src/i18n/locales/zh/sessions.ts', import.meta.url), 'utf8');
  const enSrc = readFileSync(new URL('../../src/i18n/locales/en/sessions.ts', import.meta.url), 'utf8');

  assert.match(workbenchSrc, /<WorkbenchMenu\b/);
  assert.match(workbenchSrc, /key=\{menuKey\}/);
  assert.match(workbenchSrc, /buildStageMoreMenu\(/);
  assert.match(workbenchSrc, /buildSessionRowMenu\(/);
  assert.match(workbenchSrc, /revokeAllGrants\(\)/);
  assert.match(workbenchSrc, /forkSession:\s*async\s*\(id,\s*sourceNativeId,\s*messageId,\s*options\)/);
  assert.match(workbenchSrc, /prefillDraftOnly:\s*!!options\?\.prefillDraft/);
  assert.match(workbenchSrc, /if \(!newDialogOpen \|\| !launcherOpen\) dialogPrefillDraftOnly\.current = false;/);
  assert.match(appSrc, /onOpenRecords=\{\(\)\s*=>\s*\{\s*void go\('records'\);\s*\}\}/);

  // Cross-session ACP search is wired into the Find overlay (R2); obsolete peek overlay stays removed.
  assert.match(workbenchSrc, /searchOpenAcpSessions\(/);
  assert.doesNotMatch(workbenchSrc, /peekSessionId/);
  // ADR-2: auto-approval has one state expression (the composer switch); the title bar has no badge.
  assert.doesNotMatch(workbenchSrc, /data-acp-auto-approve-badge/);
  // R3 / ADR-2: minimalist stage header removes secondary tool buttons while keeping headless IDE picker.
  assert.match(workbenchSrc, /<OpenInIdeMenu[\s\S]*headless/);
  for (const removedAttr of ['data-stage-outline', 'data-tool="companion-terminal"', 'data-stage-twiglane=""', 'data-tool="split"', 'data-tool="mobile-handoff"']) {
    assert.ok(!workbenchSrc.includes(removedAttr), `stage header should not directly render ${removedAttr}`);
  }

  assert.doesNotMatch(menuSrc, /setRootBox\(\s*null\s*\)/);
  assert.match(menuSrc, /setRootBox\(\(prev\)\s*=>/);

  for (const key of ['acpGrantsRevoke', 'acpChangedScopeTurn', 'acpChangedScopeAll']) {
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
});
