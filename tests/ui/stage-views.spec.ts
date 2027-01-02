import type { Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot } from './acpMock';
import { installDesktopFeatureStubs, openOptional } from './fixtures';
import { installPlatformFixture, installWorkbenchMock, readScroll } from './workbenchMock';
import type { TeamDetail, TeamStatus } from '../../src/types/team';

type StubWindow = Window & {
  __featureStubState: { teamCalls: string[]; teams: Map<string, TeamDetail> };
  __acpSessionState: (id: string, patch: Record<string, unknown>) => void;
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
};

function team(id: string, status: TeamStatus = 'active'): TeamDetail {
  return {
    team: {
      id, name: '团队 ' + id, goal: 'Goal', status, projectId: null, workspaceDir: '/workspace', maxConcurrency: 2, maxAutoRounds: 6,
      maxGateRetries: 2, costBudgetUsd: null, autoWakeCount: 0, mailboxCount: 0, retryCount: 0, estimatedCostUsd: 0, pauseReason: null,
      config: {}, createdAt: 1, updatedAt: 1,
    },
    members: [], tasks: [], activeLeases: [], mailbox: [],
    metrics: {
      autoWakeCount: 0, mailboxCount: 0, retryCount: 0, totalTokens: 0, estimatedCostUsd: 0, totalTasks: 0, readyTasks: 0, blockedTasks: 0,
      activeTasks: 0, waitingHumanTasks: 0, completedTasks: 0, failedTasks: 0, activeLeases: 0,
    },
  };
}

const teamCalls = (page: Page) => page.evaluate(() => (window as unknown as StubWindow).__featureStubState.teamCalls.slice());
const statuses = (page: Page) => page.evaluate(() => [...(window as unknown as StubWindow).__featureStubState.teams.values()].map((item) => item.team.status));
const teamPage = (page: Page) => page.locator('[data-stage-page="team"]');
const trigger = (page: Page) => page.locator('[data-rail-team]').first();
const longTalk = Array.from({ length: 40 }, (_, n) => agentMessage('m' + n, `Paragraph ${n}\n\n` + 'text '.repeat(60)));
const talk = (id: string, title: string, timeline = [agentMessage('m-' + id, 'Hello from ' + title)]) =>
  snapshot({ id, info: { title, updatedAt: null, usage: null }, timeline });

/** One whole turn of a conversation. Events of one frame are folded, so the start gets frames of its own. */
async function runTurn(page: Page, id: string) {
  await page.evaluate(async (id) => {
    const state = (window as unknown as StubWindow).__acpSessionState;
    state(id, { seq: 5, state: 'running' });
    for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
    state(id, { seq: 6, state: 'ready', lastTurnReason: 'end_turn' });
  }, id);
}

async function openSwitch(page: Page) {
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog').filter({ has: page.getByRole('combobox') });
  await palette.getByRole('combobox').fill('团队');
  return palette;
}

test('switched off, saved teams have no entry and are not read; the settings row turns them on and off in place', async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('a1', '甲')] });
  await installDesktopFeatureStubs(page, { teams: [team('one'), team('two'), team('old', 'completed')] });
  await openWorkbench(page);
  await expect(page.getByRole('log')).toContainText('Hello from 甲');
  await expect(trigger(page)).toHaveCount(0);
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  await expect(page.locator('[data-workbench-menu="root"]')).toBeVisible();
  await expect(page.locator('[data-stage-agent-team]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  const palette = await openSwitch(page);
  const teamOption = palette.getByRole('option', { name: /^Agent 团队/ });
  await expect(teamOption).toHaveCount(1);
  expect(await teamCalls(page)).toEqual([]);

  await teamOption.click();
  const settings = page.getByRole('dialog', { name: '设置' });
  const row = settings.locator('#settings-agent-teams');
  const toggle = row.getByRole('switch', { name: 'Agent 团队' });
  const autoResumeToggle = row.locator('[data-agent-team-auto-resume]').getByRole('switch');
  await expect(row).toBeInViewport();
  await expect(row).toContainText('用量高于单个会话');
  await expect(row.locator('[data-agent-team-count="3"]')).toContainText('手动继续或一键恢复');
  await expect(toggle).not.toBeChecked();
  await expect(autoResumeToggle).not.toBeChecked();
  await expect(autoResumeToggle).toBeDisabled();
  // The one read while off: how many teams are saved.
  expect(await teamCalls(page)).toEqual(['team_list']);

  await toggle.click();
  await expect(toggle).toBeChecked();
  // Auto-resume stays off by default even after enabling Agent Teams, and can be toggled on/off.
  await expect(autoResumeToggle).toBeEnabled();
  await expect(autoResumeToggle).not.toBeChecked();
  await autoResumeToggle.click();
  await expect(autoResumeToggle).toBeChecked();
  expect(await page.evaluate(() => (window as unknown as { __featureStubState: { agentTeamsAutoResume: boolean } }).__featureStubState.agentTeamsAutoResume)).toBe(true);
  await autoResumeToggle.click();
  await expect(autoResumeToggle).not.toBeChecked();
  await expect.poll(() => statuses(page)).toEqual(['paused', 'paused', 'completed']);
  await page.evaluate(() => {
    for (const { team } of (window as unknown as StubWindow).__featureStubState.teams.values()) if (team.status === 'paused') team.status = 'active';
  });
  await page.keyboard.press('Escape');
  await trigger(page).click();
  await expect(teamPage(page)).toContainText('团队 one');

  // Cancelling changes nothing.
  await (await openSwitch(page)).getByRole('option', { name: /Agent 团队.*终端与启动/ }).click();
  const confirm = page.locator('.confirmation-dialog');
  await toggle.click();
  await expect(confirm).toContainText('有 2 个团队正在运行');
  await expect(confirm).toContainText('不会自动继续');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(toggle).toBeChecked();
  expect(await statuses(page)).toEqual(['active', 'active', 'completed']);

  // A failed write keeps the switch and says so.
  await page.evaluate(() => {
    const api = (window as unknown as StubWindow).__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    let failed = false;
    api.invoke = async (command, args) => {
      if (command === 'set_agent_teams_enabled' && !failed) { failed = true; throw { code: 'native_error', message: '数据库正忙', action: '请稍后再试' }; }
      return invoke(command, args);
    };
  });
  await toggle.click();
  await confirm.getByRole('button', { name: '暂停团队并关闭' }).click();
  await expect(row.getByRole('alert')).toContainText('数据库正忙');
  await expect(toggle).toBeChecked();
  expect(await statuses(page)).toEqual(['active', 'active', 'completed']);

  await toggle.click();
  await confirm.getByRole('button', { name: '暂停团队并关闭' }).click();
  await expect(toggle).not.toBeChecked();
  await expect(row.getByRole('alert')).toHaveCount(0);
  expect(await statuses(page)).toEqual(['paused', 'paused', 'completed']);
  await page.evaluate(() => { (window as unknown as StubWindow).__featureStubState.teamCalls.length = 0; });
  await page.keyboard.press('Escape');
  await expect(teamPage(page)).toHaveCount(0);
  await expect(trigger(page)).toHaveCount(0);
  await expect(page.getByRole('log')).toContainText('Hello from 甲');
  expect(await teamCalls(page)).toEqual([]);

  // On again: the teams are back and still paused, and the view does not reopen by itself.
  await (await openSwitch(page)).getByRole('option', { name: /^Agent 团队/ }).click();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(trigger(page)).toBeVisible();
  await expect(teamPage(page)).toHaveCount(0);
  await trigger(page).click();
  await expect(teamPage(page).locator('[data-team-status="paused"]')).toBeVisible();
});

test('sidebar team section shows active progress, multi-pane grid shortcut, sessionsRead retry, and collapsible history archive with clone and delete warning', async ({ page }) => {
  const activeDetail = team('live-team', 'active');
  activeDetail.team.name = '核心交付队';
  activeDetail.members = [
    {
      id: 'lm0', teamId: 'live-team', name: '规划', role: '规划', rolePrompt: '', isLead: true, toolId: 'codex',
      launchMode: 'acp', model: null, permissionProfile: 'workspace_safe', sessionId: 'a1', worktreePath: null,
      sharedDirectory: true, status: 'idle', transportMode: 'mcp', autoWakeCount: 0, tokensUsed: 0, estimatedCostUsd: 0,
      lastActiveAt: null, createdAt: 1, updatedAt: 1,
    },
    {
      id: 'lm1', teamId: 'live-team', name: '后端', role: '实现', rolePrompt: '', isLead: false, toolId: 'codex',
      launchMode: 'acp', model: null, permissionProfile: 'workspace_safe', sessionId: 'b1', worktreePath: '/workspace/.wt/lm1',
      sharedDirectory: false, status: 'busy', transportMode: 'mcp', autoWakeCount: 0, tokensUsed: 0, estimatedCostUsd: 0,
      lastActiveAt: null, createdAt: 1, updatedAt: 1,
    },
    {
      id: 'lm2', teamId: 'live-team', name: '复核', role: '复核', rolePrompt: '', isLead: false, toolId: 'codex',
      launchMode: 'acp', model: null, permissionProfile: 'workspace_safe', sessionId: null, worktreePath: null,
      sharedDirectory: true, status: 'idle', transportMode: 'mcp', autoWakeCount: 0, tokensUsed: 0, estimatedCostUsd: 0,
      lastActiveAt: null, createdAt: 1, updatedAt: 1,
    },
  ];

  const doneDetail = team('archived-done', 'completed');
  doneDetail.team.name = '已验收归档队';
  doneDetail.team.goal = '完成历史归档与克隆验证';
  doneDetail.members = [
    {
      id: 'am0', teamId: 'archived-done', name: '历史执行', role: '实现', rolePrompt: '执行者', isLead: true, toolId: 'codex',
      launchMode: 'acp', model: 'gpt-5.4', permissionProfile: 'workspace_safe', sessionId: null, worktreePath: '/workspace/.wt/am0',
      sharedDirectory: false, status: 'stopped', transportMode: 'mcp', autoWakeCount: 0, tokensUsed: 0, estimatedCostUsd: 0,
      lastActiveAt: null, createdAt: 1, updatedAt: 1,
    },
  ];

  await installAcpMock(page, { conversations: [talk('a1', '甲'), talk('b1', '乙')] });
  await installDesktopFeatureStubs(page, {
    agentTeamsEnabled: true,
    teams: [activeDetail, doneDetail],
  });
  // Fail the first list_workbench_sessions call so sessionsRead enters 'failed' with retry affordance.
  await page.addInitScript(() => {
    const api = (window as unknown as StubWindow).__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    let failedOnce = false;
    api.invoke = async (command, args) => {
      if (command === 'list_workbench_sessions' && !failedOnce) {
        failedOnce = true;
        throw { code: 'native_error', message: '会话列表读取超时', action: '' };
      }
      return invoke(command, args);
    };
  });
  await openWorkbench(page);

  const section = page.locator('[data-rail-teams-section]');
  await expect(section).toBeVisible();
  await expect(section.locator('[data-rail-teams-sessions-read="failed"]')).toBeVisible();
  await expect(section.locator('[data-rail-team-sync="failed"]')).toBeVisible();
  await expect(section.locator('[data-rail-member="lm2"]')).toHaveAttribute('data-sessions-read', 'failed');
  await expect(section.locator('[data-rail-member="lm2"]')).not.toContainText('未启动');
  await section.locator('[data-rail-teams-retry]').click();
  await expect(section).toHaveAttribute('data-sessions-read', 'known');

  // Active team shows 2/3 live progress and one-click multi-pane grid trigger.
  await expect(section.locator('[data-group="team:live-team"]')).toContainText('2/3');
  const gridBtn = section.locator('[data-rail-team-grid="live-team"]');
  await expect(gridBtn).toBeAttached();
  await gridBtn.click({ force: true });
  await expect(page.locator('[data-grid-topology]')).toHaveAttribute('data-grid-topology', '2h');

  // Collapsible archived history section: expand, view read-only history, clone into launch form, and delete with worktree warning.
  const archiveGroup = page.locator('[data-group="archived-teams"]');
  await expect(archiveGroup).toBeVisible();
  await archiveGroup.locator('[data-group-toggle="archived-teams"]').click();
  const archivedRow = archiveGroup.locator('[data-rail-archived-team="archived-done"]');
  await expect(archivedRow).toBeVisible();

  // Open archived team in read-only view.
  await archivedRow.locator('[data-rail-team="archived-done"]').click();
  await expect(teamPage(page).locator('[data-team-status="completed"]')).toBeVisible();
  await expect(teamPage(page).locator('[data-team-command-bar]')).toHaveCount(0);

  // Clone archived team pre-fills TeamLaunchDialog with cloned roster & model (goal starts blank for the new mission).
  await archivedRow.locator('[data-rail-team-clone="archived-done"]').click({ force: true });
  const form = page.locator('[data-stage-page="team-new"]');
  await expect(form).toBeVisible();
  await expect(form.locator('[data-team-member-draft="0"]')).toContainText('历史执行');
  await expect(form.locator('[data-team-member-draft="0"]')).toContainText('gpt-5.4');
  await form.locator('[data-stage-back]').click();

  // Delete archived team prompts with worktree warning before calling team_delete.
  await archivedRow.locator('[data-rail-team-delete="archived-done"]').click({ force: true });
  const confirm = page.locator('.confirmation-dialog');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('工作树');
  await confirm.getByRole('button', { name: /删除/ }).click();
  await expect(archiveGroup).toHaveCount(0);
});

test('the settings search finds the switch', async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('a1', '甲')] });
  await installDesktopFeatureStubs(page);
  await openWorkbench(page);
  await page.keyboard.press('ControlOrMeta+,');
  const settings = page.getByRole('dialog', { name: '设置' });
  await settings.getByRole('searchbox').or(settings.getByRole('combobox')).first().fill('团队');
  await settings.getByText('Agent 团队', { exact: true }).first().click();
  await expect(settings.getByRole('switch', { name: 'Agent 团队' })).toBeInViewport();
});

test('a conversation behind the team keeps its place, draft and unread mark, and takes no shortcuts', async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('a1', '甲', longTalk), talk('b1', '乙')] });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [team('one')] });
  await openWorkbench(page);
  const row = (id: string) => page.locator(`[data-session-id="${id}"]`).first();
  await row('a1').click();
  const pane = page.locator('[data-pane-session="a1"]');
  await expect(pane).toContainText('Paragraph 39');
  const draft = pane.locator('[data-acp-input-wrap] textarea');
  await draft.fill('Unsent words');
  const log = pane.getByRole('log');
  const scroller = () => log.evaluate((node) => node.scrollTop);
  const bottom = await scroller();
  await log.hover();
  await page.mouse.wheel(0, -1500);
  const settled = () => log.evaluate((node) => new Promise<number>((resolve) => {
    let last = node.scrollTop;
    let still = 0;
    const look = () => {
      still = node.scrollTop === last ? still + 1 : 0;
      last = node.scrollTop;
      if (still >= 12) resolve(last); else requestAnimationFrame(look);
    };
    look();
  }));
  await expect.poll(settled).toBeLessThan(bottom - 1000);
  const before = await settled();
  await pane.evaluate((node) => { (node as HTMLElement & { __kept?: boolean }).__kept = true; });

  await trigger(page).click();
  await expect(teamPage(page)).toBeVisible();
  await expect(pane).toBeHidden();
  await expect(teamPage(page)).toBeFocused();
  // Find, split, inspector and the detail switch belong to the session in front: there is none.
  for (const keys of ['ControlOrMeta+Shift+f', 'ControlOrMeta+Shift+d', 'ControlOrMeta+Shift+e', 'ControlOrMeta+Shift+m', 'Control+o', 'Control+`']) await page.keyboard.press(keys);
  await expect(page.locator('[data-find-mode]')).toHaveCount(0);
  await expect(page.locator('[data-grid-topology]')).toHaveAttribute('data-grid-topology', '1');

  // A turn that ends behind the team is unread, and the global inbox has it.
  await runTurn(page, 'a1');
  await page.keyboard.press('ControlOrMeta+Shift+i');
  const inbox = page.locator('[data-global-inbox]');
  await expect(inbox).toContainText('Codex · a1');
  await page.keyboard.press('Escape');
  await expect(inbox).toHaveCount(0);
  await expect(teamPage(page)).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(teamPage(page)).toHaveCount(0);
  await expect(pane).toBeVisible();
  expect(await pane.evaluate((node) => (node as HTMLElement & { __kept?: boolean }).__kept)).toBe(true);
  await expect(draft).toHaveValue('Unsent words');
  await expect.poll(async () => Math.abs(await scroller() - before)).toBeLessThanOrEqual(2);
  // Seen now.
  await page.keyboard.press('ControlOrMeta+Shift+i');
  await expect(inbox).toBeVisible();
  await expect(inbox).not.toContainText('Codex · a1');
});

test('a terminal behind the team keeps its history and place, and gets no input', freshPage('page.clock'), async ({ page }) => {
  await page.clock.install();
  await installPlatformFixture(page);
  await installWorkbenchMock(page);
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [team('one')] });
  await openWorkbench(page);
  const pane = page.locator('[data-pane-session="s1"]');
  await expect(pane.locator('.xterm')).toBeVisible();
  type OutputWindow = Window & { __output: (text: string) => void; __writes: string[] };
  await page.evaluate(() => (window as unknown as OutputWindow).__output(Array.from({ length: 2000 }, (_, n) => 'line ' + n).join('\r\n') + '\r\n'));
  const viewport = pane.locator('.xterm-scrollable-element');
  await expect.poll(async () => (await readScroll(viewport)).max).toBeGreaterThan(1500);
  await viewport.hover();
  for (let turn = 0; turn < 10; turn++) await page.mouse.wheel(0, -400);
  await expect.poll(async () => (await readScroll(viewport)).remaining).toBeGreaterThan(20);
  // The wheel scrolls smoothly and can pause between two reads: it is over once ten in a row agree.
  let before = await readScroll(viewport);
  let still = 0;
  await expect.poll(async () => {
    const now = await readScroll(viewport);
    still = now.top === before.top ? still + 1 : 0;
    before = now;
    return still;
  }, { intervals: [50] }).toBeGreaterThanOrEqual(10);
  const lines = await pane.locator('.xterm-rows').innerText();

  await trigger(page).click();
  await expect(teamPage(page)).toBeVisible();
  await expect(pane).toBeHidden();
  await page.evaluate(() => { (window as unknown as OutputWindow).__writes.length = 0; });
  await page.keyboard.press('x');
  // Background panes lose most of their history after five seconds; a covered one must not.
  await page.clock.fastForward(20_000);
  expect(await page.evaluate(() => (window as unknown as OutputWindow).__writes)).toEqual([]);

  await page.locator('[data-stage-back]').click();
  await expect(pane).toBeVisible();
  await expect.poll(async () => (await readScroll(viewport)).max).toBe(before.max);
  expect((await readScroll(viewport)).top).toBe(before.top);
  await expect.poll(() => pane.locator('.xterm-rows').innerText()).toBe(lines);
});

test('every way of choosing a session leaves the team, and a new conversation starts from it', async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('a1', '甲'), talk('b1', '乙')] });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [team('one')] });
  await openWorkbench(page);
  const row = (id: string) => page.locator(`[data-session-id="${id}"]`).first();
  await row('a1').click();
  const shown = (id: string) => page.locator(`[data-pane-session="${id}"]`);
  const openTeam = async () => {
    await trigger(page).click();
    await expect(teamPage(page)).toBeVisible();
  };
  const back = async (id: string) => {
    await expect(shown(id)).toBeVisible();
    await expect(teamPage(page)).toHaveCount(0);
  };
  await openTeam();
  await row('a1').click(); // the one that is already selected
  await back('a1');
  await openTeam();
  await page.keyboard.press('Control+Tab');
  await back('b1');
  await openTeam();
  const order = await page.locator('[data-session-id]').evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.sessionId!));
  await page.keyboard.press('ControlOrMeta+1');
  await back(order[0]);
  await openTeam();
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog').filter({ has: page.getByRole('combobox') });
  await palette.getByRole('combobox').fill('b1');
  await palette.getByRole('option', { name: /b1/ }).first().click();
  await back('b1');
  await openTeam();
  await runTurn(page, 'a1');
  await page.keyboard.press('ControlOrMeta+Shift+i');
  await page.locator('[data-global-inbox] [data-inbox-open]').first().click();
  await back('a1');
  await openTeam();
  await page.keyboard.press('Alt+n');
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
  await expect(teamPage(page)).toHaveCount(0);
});

test('a new conversation left open behind another view does not cover the session that is chosen', async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('a1', '甲'), talk('b1', '乙')], remoteHost: true });
  await page.addInitScript(() => localStorage.removeItem('cliora:remote-target')); // start on this computer
  await installDesktopFeatureStubs(page, {
    agentTeamsEnabled: true, teams: [team('one')],
    compareGroups: [{
      id: 'cmp', title: 'Compare', repositoryRoot: '/repo', adoptedCandidateId: null, createdAt: 1, updatedAt: 1,
      data: { prompt: 'Test the result', candidates: ['a1', 'b1'].map((id) => ({
        sessionId: id, id, label: id, toolId: 'codex', mode: 'normal', interaction: 'acp', launchError: null,
        branch: id, worktreePath: '/repo/' + id, startedAt: 1, finishedAt: null,
      })) },
    }],
  });
  await openWorkbench(page);
  const launcher = page.locator('[data-workbench-launcher]');
  const root = page.locator('[data-stage-view]');
  const openers = {
    team: () => trigger(page).click(),
    compare: () => page.locator('[data-compare-group-summary="cmp"]').click(),
  };
  const cover = async (view: keyof typeof openers) => {
    await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
    await expect(launcher).toBeVisible();
    await openers[view]();
    await expect(root).toHaveAttribute('data-stage-view', view);
    await expect(launcher).toHaveCount(0);
  };
  await page.locator('[data-session-id="a1"]').first().click();
  let current = 'a1';
  for (const view of ['team', 'compare'] as const) for (const keys of ['Control+Tab', 'Control+Shift+Tab']) {
    await cover(view);
    await page.keyboard.press(keys);
    current = current === 'a1' ? 'b1' : 'a1';
    await expect(root).toHaveAttribute('data-stage-view', 'sessions');
    await expect(page.locator(`[data-pane-session="${current}"]`)).toBeVisible();
    await expect(launcher).toHaveCount(0);
  }
  // Going back without choosing a session returns to the new conversation.
  await cover('team');
  await teamPage(page).locator('[data-stage-back]').click();
  await expect(launcher).toBeVisible();

  // Another host shows its own sessions.
  await openers.team();
  await page.locator('.sidebar-host').getByRole('button', { name: '运行位置：本机' }).click();
  await page.getByRole('option', { name: /SSH fixture/ }).click();
  await expect(page.locator('.sidebar-host').getByRole('button', { name: /SSH fixture/ })).toBeVisible();
  await expect(root).toHaveAttribute('data-stage-view', 'sessions');
  await page.locator('.sidebar-host').getByRole('button', { name: /SSH fixture/ }).click();
  await page.getByRole('option', { name: /本机/ }).click();
  await expect(page.locator(`[data-pane-session="${current}"]`)).toBeVisible();
  await expect(launcher).toHaveCount(0);
});

test('a system notification and a switch of the host leave the team', async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('a1', '甲'), talk('b1', '乙')], remoteHost: true });
  await page.addInitScript(() => localStorage.removeItem('cliora:remote-target')); // start on this computer
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [team('one')] });
  await openWorkbench(page);
  await page.locator('[data-session-id="a1"]').first().click();
  const open = (sessionId: string) => page.evaluate((sessionId) => (window as unknown as { __acpEmit: (name: string, payload: unknown) => void })
    .__acpEmit('cliora:attention-open', { sessionId, targetId: 'local' }), sessionId);
  // Another session, then the one that is already selected.
  for (const id of ['b1', 'b1']) {
    await trigger(page).click();
    await expect(teamPage(page)).toBeVisible();
    await open(id);
    await expect(page.locator(`[data-pane-session="${id}"]`)).toBeVisible();
    await expect(teamPage(page)).toHaveCount(0);
  }
  await trigger(page).click();
  await expect(teamPage(page)).toBeVisible();
  await page.locator('.sidebar-host').getByRole('button', { name: '运行位置：本机' }).click();
  await page.getByRole('option', { name: /SSH fixture/ }).click();
  await expect(page.locator('.sidebar-host').getByRole('button', { name: /SSH fixture/ })).toBeVisible();
  await expect(teamPage(page)).toHaveCount(0);
});

test('the form of a new team keeps its draft while a session is looked at', async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('a1', '甲')] });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true });
  await openWorkbench(page);
  await openPaneMenuItem(page, '新建团队');
  const form = page.locator('[data-stage-page="team-new"]');
  await openOptional(form);
  const name = form.locator('[data-team-name-input]');
  await name.fill('Draft team');
  await name.press('Escape');
  await expect(form).toBeVisible();
  await form.locator('[data-stage-back]').click();
  await expect(form).toBeHidden();
  await openPaneMenuItem(page, '新建团队');
  await expect(name).toHaveValue('Draft team');
  // Only clearing it, after a question, gives the draft up.
  const confirm = page.locator('.confirmation-dialog');
  await form.locator('[data-team-draft-clear]').click();
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(name).toHaveValue('Draft team');
  await form.locator('[data-team-draft-clear]').click();
  await confirm.getByRole('button', { name: '清空' }).click();
  await openOptional(form);
  await expect(name).toHaveValue('');
});

for (const width of [720, 1360]) test(`the team title bar carries the window and session controls at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 840 });
  await installAcpMock(page, {
    windowChrome: 'windows',
    conversations: [talk('a1', '甲'), snapshot({ id: 'b1', state: 'auth_required', info: { title: '乙', updatedAt: null, usage: null } })],
  });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [team('one')] });
  await openWorkbench(page);
  const narrow = width <= 760;
  if (narrow) await openPaneMenuItem(page, '团队工作区');
  else await trigger(page).click();
  await expect(teamPage(page)).toBeVisible();
  const bar = teamPage(page).locator('header').first();
  const box = (await bar.boundingBox())!;
  const drags = () => page.evaluate(() => (window as unknown as { __acpTest: { windowDragStarts: number } }).__acpTest.windowDragStarts);
  if (narrow) {
    await bar.locator('[data-narrow-session-trigger]').click();
    await page.locator('[data-narrow-session-popover] [data-session-id="a1"]').click();
    await expect(teamPage(page)).toHaveCount(0);
    await openPaneMenuItem(page, '团队工作区');
    await bar.locator('[data-inbox-trigger]').click();
  } else {
    expect(Math.round(box.height)).toBe(40);
    const controls = bar.locator('.window-control');
    await expect(controls).toHaveCount(3);
    const last = (await controls.last().boundingBox())!;
    expect(Math.round(last.x + last.width)).toBe(width);
    const count = await drags();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    expect(await drags()).toBe(count + 1);
    await page.locator('[data-inbox-trigger]:visible').first().click();
  }
  await expect(page.locator('[data-global-inbox]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(teamPage(page)).toBeVisible();
  await bar.locator('[data-stage-back]').click();
  await expect(page.locator('[data-pane-session="a1"]')).toBeVisible();
  if (!narrow) await expect(page.locator('header[class*="stageBar"] .window-control')).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
});
