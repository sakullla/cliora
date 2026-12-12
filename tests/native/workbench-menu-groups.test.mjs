import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  STAGE_MENU_GROUPS,
  buildSessionRowMenu,
  buildStageMoreMenu,
  flattenMenuActions,
} from '../../src/features/sessions/workbenchMenuModel.ts';

const LABELS = {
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
  acpDiagnosticsLabel: '诊断信息',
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
  acpAutoApprove: '自动批准',
  acpAutoApproveHint: '自动批准提示',
  acpEndTurn: '结束本轮',
  acpEndTurnHint: '结束本轮提示',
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
  autoApprove: true,
  labels: LABELS,
};

/** Splits a flat menu at its dividers into ordered lists of entry ids. */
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

test('the stage More menu has four responsibility groups and ends with the destructive group', () => {
  assert.deepEqual([...STAGE_MENU_GROUPS], ['conversation', 'session', 'access', 'view', 'danger']);
  const nodes = buildStageMoreMenu(FULL_ACP);
  assert.equal(nodes.filter((node) => node.kind === 'submenu').length, 0);
  assert.deepEqual(groupsOf(nodes), [
    ['acp-history', 'acp-new-conversation', 'acp-fork', 'acp-fallback-terminal'],
    ['rename-session', 'pin-session', 'acp-export', 'acp-diagnostics'],
    ['acp-auto-approve', 'acp-revoke-grants', 'task-changes', 'open-folder', 'copy-path', 'worktree-setup'],
    ['appearance', 'shortcuts'],
    ['acp-delete-history', 'acp-end-turn', 'close-session'],
  ]);
  const dividers = nodes.filter((node) => node.kind === 'divider').map((node) => node.id);
  assert.deepEqual(dividers, ['stage-group-session', 'stage-group-access', 'stage-group-view', 'stage-group-danger']);
  // Only the last entry is styled as danger, and it is the last item of the menu.
  const actions = flattenMenuActions(nodes);
  assert.deepEqual(actions.filter((action) => action.danger).map((action) => action.id), ['close-session']);
  assert.equal(actions[actions.length - 1].id, 'close-session');
});

test('the stage More menu gives each entry its own icon with the meaning ADR-2 names', () => {
  const nodes = buildStageMoreMenu(FULL_ACP);
  assertUniqueIcons(nodes, 'live ACP');
  const icon = new Map(flattenMenuActions(nodes).map((action) => [action.id, action.icon]));
  assert.equal(icon.get('open-folder'), 'folderOpen');
  assert.equal(icon.get('copy-path'), 'copy');
  assert.equal(icon.get('task-changes'), 'gitCompare');
  assert.equal(icon.get('acp-revoke-grants'), 'shieldOff');
  assert.equal(icon.get('acp-auto-approve'), 'shield');
  assert.equal(icon.get('acp-fork'), 'branch');

  const summary = buildStageMoreMenu({ ...FULL_ACP, declaredFork: false });
  assertUniqueIcons(summary, 'summary ACP');
  const summaryIcons = new Map(flattenMenuActions(summary).map((action) => [action.id, action.icon]));
  assert.equal(summaryIcons.get('acp-summary'), 'sparkle');
  assert.notEqual(summaryIcons.get('acp-summary'), summaryIcons.get('task-changes'));
});

test('terminal, remote and idle variants keep the group order and unique icons', () => {
  const terminal = buildStageMoreMenu({
    ...FULL_ACP,
    isAcp: false,
    acpIsLive: false,
    declaredList: false,
    declaredFork: false,
    canDeleteHistory: false,
    turnInFlight: false,
    grantsCount: 0,
    autoApprove: undefined,
  });
  assertUniqueIcons(terminal, 'terminal');
  assert.deepEqual(groupsOf(terminal), [
    ['terminal-clone-or-restart'],
    ['rename-session', 'pin-session'],
    ['task-changes', 'open-folder', 'copy-path', 'worktree-setup'],
    ['appearance', 'shortcuts'],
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
    autoApprove: false,
  });
  assertUniqueIcons(remote, 'remote ACP');
  assert.deepEqual(groupsOf(remote), [
    ['acp-history', 'acp-new-conversation', 'acp-summary', 'acp-fallback-terminal'],
    ['rename-session', 'pin-session', 'acp-export', 'acp-diagnostics'],
    ['acp-auto-approve', 'task-changes', 'copy-path'],
    ['appearance', 'shortcuts'],
    ['close-session'],
  ]);
  const autoApprove = flattenMenuActions(remote).find((action) => action.id === 'acp-auto-approve');
  assert.equal(autoApprove.checked, false);
  assert.equal(autoApprove.ariaPressed, false);
});

test('the session rail menu uses the same icon meanings and never repeats one', () => {
  const rowLabels = { ...LABELS, openBeside: '与 Codex 并排显示' };
  for (const declaredFork of [true, false]) {
    const nodes = buildSessionRowMenu({ ...FULL_ACP, declaredFork, canOpenBeside: true, labels: rowLabels });
    assertUniqueIcons(nodes, `row fork=${declaredFork}`);
    const icon = new Map(flattenMenuActions(nodes).map((action) => [action.id, action.icon]));
    assert.equal(icon.get('open-folder'), 'folderOpen');
    assert.equal(icon.get('copy-path'), 'copy');
    assert.equal(icon.get('acp-revoke-grants'), 'shieldOff');
  }
});

test('the new menu icons exist in the shared icon set', () => {
  const iconSrc = readFileSync(new URL('../../src/components/Icon.tsx', import.meta.url), 'utf8');
  for (const name of ['folderOpen', 'shieldOff', 'gitCompare']) {
    assert.match(iconSrc, new RegExp(`'${name}'`), `IconName lacks ${name}`);
    assert.match(iconSrc, new RegExp(`\\n  ${name}: '`), `icon path for ${name} is missing`);
  }
});
