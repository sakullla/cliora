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
  openInIde: '在 IDE 打开',
  companionTerminal: '伴随终端',
  companionTerminalShortcut: 'Ctrl+`',
  moreSubmenuLabel: '查看与设置',
  acpExportMarkdown: '导出 Markdown',
  acpDiagnosticsLabel: '诊断信息',
  continueOnMobile: '在手机上继续',
  continueOnMobileHint: '接力二维码提示',
  acpRevokeGrants: '撤销所有会话权限',
  acpDetailView: '显示详细过程',
  acpDetailViewHint: '详细过程提示',
  menuAppearance: '阅读与终端外观',
  menuShortcuts: '键盘快捷键',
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

/** A live local ACP conversation with every optional entry present. */
const FULL_ACP = {
  isAcp: true,
  acpIsLive: true,
  declaredList: true,
  declaredFork: true,
  diagnosticsCount: 1,
  grantsCount: 2,
  running: true,
  busy: false,
  isRemote: false,
  canHandoff: true,
  detailView: false,
  findOpen: false,
  canOpenInIde: true,
  canCompanionTerminal: true,
  companionOpen: false,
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

test('the redesigned stage More menu has 3 clean groups, concise submenus, and removes all duplicates (R13)', () => {
  assert.deepEqual([...STAGE_MENU_GROUPS], ['conversation', 'tools', 'danger']);
  const nodes = buildStageMoreMenu(FULL_ACP);
  assert.ok(countTopLevelEntries(nodes) <= 8, `expected <= 8 top-level entries, got ${countTopLevelEntries(nodes)}`);
  const submenus = nodes.filter((node) => node.kind === 'submenu');
  assert.deepEqual(submenus.map((s) => s.id), ['stage-create-submenu', 'stage-more-submenu']);
  assert.equal(submenus[0].label, '新建与衍生');
  assert.equal(submenus[1].label, '查看与设置');

  assert.deepEqual(groupsOf(nodes), [
    ['find-session', 'acp-history', 'stage-create-submenu'],
    ['stage-open-ide', 'companion-terminal', 'stage-more-submenu'],
    ['close-session'],
  ]);
  const dividers = nodes.filter((node) => node.kind === 'divider').map((node) => node.id);
  assert.deepEqual(dividers, ['stage-group-tools', 'stage-group-danger']);

  assert.deepEqual(groupsOf(submenus[0].items), [
    ['acp-new-conversation', 'acp-fork', 'task-handoff', 'acp-fallback-terminal'],
  ]);
  assert.deepEqual(groupsOf(submenus[1].items), [
    ['acp-export', 'acp-diagnostics', 'mobile-handoff', 'acp-revoke-grants'],
    ['acp-detail-view', 'appearance', 'shortcuts'],
  ]);

  // Duplicate entries owned by the top bar, inspector, rail menu, or composer are removed.
  const actions = flattenMenuActions(nodes);
  const actionIds = new Set(actions.map((action) => action.id));
  for (const removed of [
    'stage-split',
    'global-inbox',
    'acp-outline',
    'task-changes',
    'worktree-setup',
    'copy-path',
    'open-folder',
    'pin-session',
    'rename-session',
    'archive-session',
    'clone-beside',
    'acp-auto-approve',
    'acp-delete-history',
    'acp-end-turn',
    'task-usage',
  ]) {
    assert.equal(actionIds.has(removed), false, `${removed} should be removed from stage menu`);
  }

  // Only the last entry is styled as danger, and it is the last item of the menu.
  assert.deepEqual(actions.filter((action) => action.danger).map((action) => action.id), ['close-session']);
  assert.equal(actions[actions.length - 1].id, 'close-session');
});

test('the stage More menu gives each entry its own unique icon across level 1 and submenus', () => {
  const nodes = buildStageMoreMenu(FULL_ACP);
  assertUniqueIcons(nodes, 'live ACP');
  const icon = new Map(flattenMenuActions(nodes).map((action) => [action.id, action.icon]));
  assert.equal(icon.get('find-session'), 'search');
  assert.equal(icon.get('acp-history'), 'clock');
  assert.equal(icon.get('acp-new-conversation'), 'plus');
  assert.equal(icon.get('acp-fork'), 'branch');
  assert.equal(icon.get('task-handoff'), 'arrowRight');
  assert.equal(icon.get('acp-fallback-terminal'), 'terminal');
  assert.equal(icon.get('stage-open-ide'), 'arrowUpRight');
  assert.equal(icon.get('companion-terminal'), 'tool');
  assert.equal(icon.get('acp-export'), 'download');
  assert.equal(icon.get('acp-diagnostics'), 'info');
  assert.equal(icon.get('mobile-handoff'), 'smartphone');
  assert.equal(icon.get('acp-revoke-grants'), 'shieldOff');
  assert.equal(icon.get('acp-detail-view'), 'list');
  assert.equal(icon.get('appearance'), 'sliders');
  assert.equal(icon.get('shortcuts'), 'keyboard');
  assert.equal(icon.get('close-session'), 'close');

  const summary = buildStageMoreMenu({ ...FULL_ACP, declaredFork: false });
  assertUniqueIcons(summary, 'summary ACP');
  const summaryIcons = new Map(flattenMenuActions(summary).map((action) => [action.id, action.icon]));
  assert.equal(summaryIcons.get('acp-summary'), 'sparkle');
});

test('terminal and remote variants promote single-item submenus and keep unique icons', () => {
  const terminal = buildStageMoreMenu({
    ...FULL_ACP,
    isAcp: false,
    acpIsLive: false,
    declaredList: false,
    declaredFork: false,
    grantsCount: 0,
    canHandoff: false,
    detailView: undefined,
  });
  assert.ok(countTopLevelEntries(terminal) <= 8);
  assertUniqueIcons(terminal, 'terminal');
  // Running terminal has only terminal-clone in createItems -> promoted to level 1 cleanly.
  assert.deepEqual(groupsOf(terminal), [
    ['find-session', 'terminal-clone'],
    ['stage-open-ide', 'companion-terminal', 'stage-more-submenu'],
    ['close-session'],
  ]);
  const termMore = terminal.find((node) => node.kind === 'submenu' && node.id === 'stage-more-submenu');
  assert.deepEqual(groupsOf(termMore.items), [
    ['mobile-handoff'],
    ['appearance', 'shortcuts'],
  ]);

  const endedTerminal = buildStageMoreMenu({
    ...FULL_ACP,
    isAcp: false,
    acpIsLive: false,
    declaredList: false,
    declaredFork: false,
    running: false,
    grantsCount: 0,
    canHandoff: false,
    detailView: undefined,
  });
  assert.ok(countTopLevelEntries(endedTerminal) <= 8);
  assertUniqueIcons(endedTerminal, 'ended terminal');
  assert.deepEqual(groupsOf(endedTerminal), [
    ['find-session', 'stage-create-submenu'],
    ['stage-open-ide', 'companion-terminal', 'stage-more-submenu'],
    ['close-session'],
  ]);

  const remote = buildStageMoreMenu({
    ...FULL_ACP,
    declaredFork: false,
    grantsCount: 0,
    isRemote: true,
    canOpenInIde: false,
    canCompanionTerminal: false,
  });
  assert.ok(countTopLevelEntries(remote) <= 8);
  assertUniqueIcons(remote, 'remote ACP');
  assert.deepEqual(groupsOf(remote), [
    ['find-session', 'acp-history', 'stage-create-submenu'],
    ['stage-more-submenu'],
    ['close-session'],
  ]);
});

test('the redesigned session rail menu separates organize, collaboration/flow, and danger cleanly (R13)', () => {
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
  assertUniqueIcons(nodes, 'ACP row');
  assert.deepEqual(groupsOf(nodes), [
    ['pin-session', 'star-session', 'rename-session', 'archive-session'],
    ['open-beside', 'task-handoff', 'row-more-submenu'],
    ['close-session'],
  ]);
  const moreSub = nodes.find((node) => node.kind === 'submenu' && node.id === 'row-more-submenu');
  assert.ok(moreSub);
  assert.deepEqual(groupsOf(moreSub.items), [
    ['continue-on-mobile', 'copy-path', 'acp-export'],
  ]);

  const actions = flattenMenuActions(nodes);
  const byId = new Map(actions.map((action) => [action.id, action]));
  assert.equal(byId.get('star-session')?.checked, true);
  assert.equal(byId.get('star-session')?.ariaPressed, true);
  assert.equal(byId.get('task-handoff')?.icon, 'arrowRight');
  for (const removed of [
    'acp-history',
    'acp-fork',
    'acp-summary',
    'acp-new-conversation',
    'terminal-clone',
    'clone-beside',
    'acp-fallback-terminal',
    'acp-diagnostics',
    'worktree-setup',
    'acp-end-turn',
    'acp-delete-history',
    'global-inbox',
  ]) {
    assert.equal(byId.has(removed), false, `${removed} must not appear in session row menu`);
  }

  // Single-item More submenu promotes cleanly (e.g. terminal without mobile handoff).
  const simpleTerminalRow = buildSessionRowMenu({
    isAcp: false,
    busy: false,
    hasDirectory: true,
    pinned: false,
    starred: false,
    archived: false,
    canOpenBeside: false,
    canHandoff: false,
    labels: { ...ROW_LABELS, continueOnMobile: undefined },
  });
  assert.equal(simpleTerminalRow.filter((node) => node.kind === 'submenu').length, 0);
  assert.deepEqual(groupsOf(simpleTerminalRow), [
    ['pin-session', 'star-session', 'rename-session', 'archive-session'],
    ['copy-path'],
    ['close-session'],
  ]);
});

test('the menu icons exist in the shared icon set', () => {
  const iconSrc = readFileSync(new URL('../../src/components/Icon.tsx', import.meta.url), 'utf8');
  for (const name of ['archive', 'star', 'arrowRight', 'records', 'shieldOff', 'more', 'splitPlus', 'search', 'arrowUpRight', 'tool', 'columns', 'connections', 'smartphone', 'download', 'info', 'list', 'sliders', 'keyboard']) {
    assert.match(iconSrc, new RegExp(`'${name}'`), `IconName lacks ${name}`);
    assert.match(iconSrc, new RegExp(`\\n  ${name}: '`), `icon path for ${name} is missing`);
  }
});
