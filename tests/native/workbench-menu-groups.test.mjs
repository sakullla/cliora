import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  STAGE_MENU_GROUPS,
  buildSessionRowMenu,
  buildStageMoreMenu,
  countTopLevelEntries,
  flattenMenuActions,
} from '../../src/features/sessions/workbenchMenuModel.ts';

const LABELS = {
  acpHistoryOpen: '历史会话…',
  acpForkConversation: '分叉为新会话',
  acpForkConversationHint: '分叉提示',
  acpNewWithSummary: '带摘要新建会话',
  acpNewWithSummaryHint: '摘要提示',
  acpNewConversation: '新开一个对话',
  cloneSession: '再开一个',
  cloneBeside: '并排再开一个',
  restartSession: '重新启动',
  restartHint: '重启提示',
  acpFallbackTerminal: '改用终端在此目录启动',
  acpExportMarkdown: '导出 Markdown',
  acpDiagnosticsLabel: '诊断信息',
  acpRevokeGrants: '撤销所有会话权限',
  taskChanges: '在 Twiglane 中查看改动',
  reviewHint: '改动提示',
  openFolder: '打开所在文件夹',
  copyPath: '复制工作目录路径',
  worktreeSetupOpen: '管理工作树…',
  renameSession: '重命名会话',
  pinLabel: '置顶会话',
  archiveLabel: '归档会话',
  moreSubmenuLabel: '更多',
  menuAppearance: '阅读与终端外观',
  menuShortcuts: '键盘快捷键',
  acpDetailView: '显示详细过程',
  acpDetailViewHint: '详细过程提示',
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

/** A live local ACP conversation with every optional entry present. */
const FULL_ACP = {
  isAcp: true,
  acpIsLive: true,
  declaredList: true,
  declaredFork: true,
  canDeleteHistory: true,
  turnInFlight: true,
  diagnosticsCount: 1,
  grantsCount: 2,
  running: true,
  busy: false,
  reviewBusy: false,
  hasDirectory: true,
  hasLocalProject: true,
  isRemote: false,
  worktreeCount: 2,
  pinned: false,
  archived: false,
  canCloneBeside: true,
  detailView: false,
  findOpen: false,
  canOpenInIde: true,
  canCompanionTerminal: true,
  companionOpen: false,
  outlineOpen: false,
  showSplit: true,
  splitActive: false,
  splitDisabled: false,
  canContinueOnMobile: true,
  labels: LABELS,
};

/** Splits a menu level at its dividers into ordered lists of entry ids. */
function groupsOf(nodes) {
  const groups = [[]];
  for (const node of nodes) {
    if (node.kind === 'divider') groups.push([]);
    else groups[groups.length - 1].push(node.id);
  }
  return groups.filter((group) => group.length > 0);
}

function assertUniqueIcons(nodes, label) {
  const seen = new Map();
  for (const action of flattenMenuActions(nodes)) {
    const previous = seen.get(action.icon);
    assert.equal(previous, undefined, `${label}: icon "${action.icon}" used by both ${previous} and ${action.id}`);
    seen.set(action.icon, action.id);
  }
}

test('the stage More menu stays <= 8 level-1 entries, folds secondary items into More submenu, and removes duplicates (R7)', () => {
  assert.deepEqual([...STAGE_MENU_GROUPS], ['conversation', 'session', 'more', 'danger']);
  const nodes = buildStageMoreMenu(FULL_ACP);
  assert.ok(countTopLevelEntries(nodes) <= 8, `expected <= 8 top-level entries, got ${countTopLevelEntries(nodes)}`);
  const submenus = nodes.filter((node) => node.kind === 'submenu');
  assert.equal(submenus.length, 1);
  assert.equal(submenus[0].id, 'stage-more-submenu');
  assert.equal(submenus[0].label, '更多');

  assert.deepEqual(groupsOf(nodes), [
    ['acp-history', 'acp-new-conversation'],
    ['find-session', 'rename-session', 'worktree-setup', 'archive-session'],
    ['stage-more-submenu'],
    ['close-session'],
  ]);
  const dividers = nodes.filter((node) => node.kind === 'divider').map((node) => node.id);
  assert.deepEqual(dividers, ['stage-group-session', 'stage-group-more', 'stage-group-danger']);

  assert.deepEqual(groupsOf(submenus[0].items), [
    ['stage-open-ide', 'companion-terminal', 'acp-outline', 'stage-split', 'mobile-handoff', 'global-inbox'],
    ['clone-beside', 'acp-fork', 'acp-fallback-terminal'],
    ['pin-session', 'open-folder', 'task-changes', 'copy-path', 'acp-export', 'acp-diagnostics', 'acp-revoke-grants'],
    ['acp-detail-view', 'appearance', 'shortcuts'],
  ]);

  // Duplicate entries owned by the composer or history dialog are removed.
  const actions = flattenMenuActions(nodes);
  const actionIds = new Set(actions.map((action) => action.id));
  for (const removed of ['acp-auto-approve', 'acp-delete-history', 'acp-end-turn']) {
    assert.equal(actionIds.has(removed), false, `${removed} should be removed from stage menu`);
  }

  // Only the last entry is styled as danger, and it is the last item of the menu.
  assert.deepEqual(actions.filter((action) => action.danger).map((action) => action.id), ['close-session']);
  assert.equal(actions[actions.length - 1].id, 'close-session');
});

test('the stage More menu gives each entry its own unique icon across level 1 and More submenu', () => {
  const nodes = buildStageMoreMenu(FULL_ACP);
  assertUniqueIcons(nodes, 'live ACP');
  const icon = new Map(flattenMenuActions(nodes).map((action) => [action.id, action.icon]));
  assert.equal(icon.get('acp-new-conversation'), 'plus');
  assert.equal(icon.get('find-session'), 'search');
  assert.equal(icon.get('stage-open-ide'), 'arrowUpRight');
  assert.equal(icon.get('companion-terminal'), 'tool');
  assert.equal(icon.get('acp-outline'), 'quote');
  assert.equal(icon.get('stage-split'), 'columns');
  assert.equal(icon.get('mobile-handoff'), 'connections');
  assert.equal(icon.get('global-inbox'), 'bell');
  assert.equal(icon.get('clone-beside'), 'splitPlus');
  assert.equal(icon.get('open-folder'), 'folderOpen');
  assert.equal(icon.get('copy-path'), 'copy');
  assert.equal(icon.get('task-changes'), 'gitCompare');
  assert.equal(icon.get('acp-revoke-grants'), 'shieldOff');
  assert.equal(icon.get('archive-session'), 'archive');
  assert.equal(icon.get('acp-fork'), 'branch');

  const summary = buildStageMoreMenu({ ...FULL_ACP, declaredFork: false });
  assertUniqueIcons(summary, 'summary ACP');
  const summaryIcons = new Map(flattenMenuActions(summary).map((action) => [action.id, action.icon]));
  assert.equal(summaryIcons.get('acp-summary'), 'sparkle');
  assert.notEqual(summaryIcons.get('acp-summary'), summaryIcons.get('task-changes'));
});

test('terminal and remote variants stay <= 8 level-1 entries with clean More submenu and unique icons', () => {
  const terminal = buildStageMoreMenu({
    ...FULL_ACP,
    isAcp: false,
    acpIsLive: false,
    declaredList: false,
    declaredFork: false,
    canDeleteHistory: false,
    turnInFlight: false,
    grantsCount: 0,
    detailView: undefined,
  });
  assert.ok(countTopLevelEntries(terminal) <= 8);
  assertUniqueIcons(terminal, 'terminal');
  assert.deepEqual(groupsOf(terminal), [
    ['terminal-clone'],
    ['find-session', 'rename-session', 'worktree-setup', 'archive-session'],
    ['stage-more-submenu'],
    ['close-session'],
  ]);
  const termMore = terminal.find((node) => node.kind === 'submenu');
  assert.deepEqual(groupsOf(termMore.items), [
    ['stage-open-ide', 'companion-terminal', 'stage-split', 'mobile-handoff', 'global-inbox'],
    ['clone-beside'],
    ['pin-session', 'open-folder', 'task-changes', 'copy-path'],
    ['appearance', 'shortcuts'],
  ]);

  const endedTerminal = buildStageMoreMenu({
    ...FULL_ACP,
    isAcp: false,
    acpIsLive: false,
    declaredList: false,
    declaredFork: false,
    canDeleteHistory: false,
    turnInFlight: false,
    running: false,
    grantsCount: 0,
    detailView: undefined,
  });
  assert.ok(countTopLevelEntries(endedTerminal) <= 8);
  assertUniqueIcons(endedTerminal, 'ended terminal');
  assert.deepEqual(groupsOf(endedTerminal), [
    ['terminal-clone', 'terminal-restart'],
    ['find-session', 'rename-session', 'worktree-setup', 'archive-session'],
    ['stage-more-submenu'],
    ['close-session'],
  ]);

  const remote = buildStageMoreMenu({
    ...FULL_ACP,
    declaredFork: false,
    canDeleteHistory: false,
    turnInFlight: false,
    grantsCount: 0,
    hasLocalProject: false,
    isRemote: true,
    canOpenInIde: false,
    canCompanionTerminal: false,
    archived: true,
  });
  assert.ok(countTopLevelEntries(remote) <= 8);
  assertUniqueIcons(remote, 'remote ACP');
  assert.deepEqual(groupsOf(remote), [
    ['acp-history', 'acp-new-conversation'],
    ['find-session', 'rename-session', 'archive-session'],
    ['stage-more-submenu'],
    ['close-session'],
  ]);
  const remoteMore = remote.find((node) => node.kind === 'submenu');
  assert.deepEqual(groupsOf(remoteMore.items), [
    ['acp-outline', 'stage-split', 'mobile-handoff', 'global-inbox'],
    ['clone-beside', 'acp-summary', 'acp-fallback-terminal'],
    ['pin-session', 'task-changes', 'copy-path', 'acp-export', 'acp-diagnostics'],
    ['acp-detail-view', 'appearance', 'shortcuts'],
  ]);
  const archive = flattenMenuActions(remote).find((action) => action.id === 'archive-session');
  assert.equal(archive.checked, true);
  assert.equal(archive.ariaPressed, true);
});

test('the session rail menu includes archive, drops duplicate delete-history, and keeps unique icons', () => {
  const rowLabels = { ...LABELS, openBeside: '与 Codex 并排显示' };
  for (const declaredFork of [true, false]) {
    const nodes = buildSessionRowMenu({ ...FULL_ACP, declaredFork, canOpenBeside: true, labels: rowLabels });
    assertUniqueIcons(nodes, `row fork=${declaredFork}`);
    const actions = flattenMenuActions(nodes);
    const icon = new Map(actions.map((action) => [action.id, action.icon]));
    assert.equal(icon.get('archive-session'), 'archive');
    assert.equal(icon.get('acp-new-conversation'), 'plus');
    assert.equal(icon.get('clone-beside'), 'splitPlus');
    assert.equal(icon.get('open-folder'), 'folderOpen');
    assert.equal(icon.get('copy-path'), 'copy');
    assert.equal(icon.get('acp-revoke-grants'), 'shieldOff');
    assert.equal(icon.has('acp-delete-history'), false);
    assert.equal(icon.has('global-inbox'), false);
  }
});

test('the menu icons exist in the shared icon set', () => {
  const iconSrc = readFileSync(new URL('../../src/components/Icon.tsx', import.meta.url), 'utf8');
  for (const name of ['archive', 'folderOpen', 'shieldOff', 'gitCompare', 'more', 'splitPlus', 'search', 'arrowUpRight', 'tool', 'quote', 'columns', 'connections', 'bell']) {
    assert.match(iconSrc, new RegExp(`'${name}'`), `IconName lacks ${name}`);
    assert.match(iconSrc, new RegExp(`\\n  ${name}: '`), `icon path for ${name} is missing`);
  }
});
