import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot, toolItem } from './acpMock';
import { installDesktopFeatureStubs } from './fixtures';
import type { MailboxKind, TaskStatus, TeamDetail, TeamTaskRecord } from '../../src/types/team';

type StubWindow = Window & {
  __featureStubState: { teamCalls: string[]; teams: Map<string, TeamDetail> };
  __emitFeatureEvent: (name: string, data: unknown) => void;
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
};

function task(id: string, status: TaskStatus, extra: Partial<TeamTaskRecord> = {}): TeamTaskRecord {
  return {
    id, teamId: 'T', title: 'Task ' + id, goal: '', status, priority: 0, assignedMemberId: null, claimedByMemberId: null, dependsOn: [], ownedPaths: [],
    acceptanceCriteria: [], verificationGate: null, upstreamSummary: '', resultSummary: '', lastGateDiagnostic: null, statusReason: null,
    autoRounds: 0, gateRetries: 0, maxRetries: 2, createdAt: 1, updatedAt: 1, startedAt: null, completedAt: null, ...extra,
  };
}

function team(tasks: TeamTaskRecord[], sessions: Array<string | null> = [null, null]): TeamDetail {
  return {
    team: {
      id: 'T', name: '检索与索引', goal: 'Goal', status: 'active', projectId: null, workspaceDir: '/workspace', maxConcurrency: 2, maxAutoRounds: 6,
      maxGateRetries: 2, costBudgetUsd: null, autoWakeCount: 0, mailboxCount: 0, retryCount: 0, estimatedCostUsd: 0, pauseReason: null,
      config: {}, createdAt: 1, updatedAt: 1,
    },
    members: sessions.map((sessionId, index) => ({
      id: 'm' + index, teamId: 'T', name: ['规划', '后端', '复核'][index], role: '', rolePrompt: '', isLead: !index, toolId: 'codex', launchMode: 'acp',
      model: null, permissionProfile: 'manual', sessionId, worktreePath: null, sharedDirectory: true, status: 'idle', transportMode: 'mcp',
      autoWakeCount: 0, tokensUsed: 0, estimatedCostUsd: 0, lastActiveAt: null, createdAt: 1, updatedAt: 1,
    })),
    tasks, activeLeases: [], mailbox: [],
    metrics: {
      autoWakeCount: 0, mailboxCount: 0, retryCount: 0, totalTokens: 0, estimatedCostUsd: 0, totalTasks: 0, readyTasks: 0, blockedTasks: 0,
      activeTasks: 0, waitingHumanTasks: 0, completedTasks: 0, failedTasks: 0, activeLeases: 0,
    },
  };
}

const message = (n: number, kind: MailboxKind, subject: string, body: string, from: string | null, to: string | null, taskId: string | null = null) => ({
  id: 'msg-' + n, teamId: 'T', fromMemberId: from, toMemberId: to, taskId, kind, subject, body, deliveryState: 'delivered' as const, readAt: null,
  createdAt: 1782000000000 + n,
});
const talk = (id: string, title: string) => snapshot({ id, info: { title, updatedAt: null, usage: null }, timeline: [agentMessage('m-' + id, 'Hello from ' + id)] });
const group = (page: Page, name: string) => page.locator(`[data-team-group="${name}"]`);
const side = (page: Page) => page.locator('[data-team-side]');
const teamPage = (page: Page) => page.locator('[data-stage-page="team"]');
const rail = (page: Page) => page.locator('[data-group="team:T"]');

async function open(page: Page, detail: TeamDetail, conversations = [talk('solo', '单独的会话')], size = { width: 1360, height: 900 }) {
  await installAcpMock(page, { conversations });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true, teams: [detail] });
  await page.setViewportSize(size);
  await openWorkbench(page);
}

test('what needs the user is on top and is settled in place, releases only after a question', async ({ page }) => {
  const gate = { kind: 'command' as const, command: 'npm', args: ['test'] };
  const detail = team([
    task('running', 'in_progress', { claimedByMemberId: 'm1', startedAt: 5 }),
    task('next', 'ready'),
    task('failed', 'failed', { assignedMemberId: 'm1', statusReason: '1 项测试未通过' }),
    task('waiting', 'waiting_human', { claimedByMemberId: 'm1', startedAt: 5, verificationGate: gate, resultSummary: 'Ready' }),
  ], ['s-lead', 's-back']);
  const allow = { optionId: 'yes', name: 'Allow once', kind: 'allow_once' };
  const deny = { optionId: 'no', name: 'Deny once', kind: 'reject_once' };
  const request = (requestId: string, rawInput: string) => toolItem(requestId, { title: 'Run', toolKind: 'execute', rawInput, permission: { requestId, turnId: 'turn-1', options: [allow, deny] } });
  await open(page, detail, [talk('solo', '单独的会话'), talk('s-lead', '规划会话'), snapshot({
    id: 's-back', state: 'waiting_permission', pending: ['plain', 'secret'], timeline: [request('plain', 'npm run check'), request('secret', 'read_secret hidden-canary')],
  })]);
  await rail(page).locator('[data-rail-team]').click();
  const needs = group(page, 'attention');
  await expect(needs.locator('h3')).toHaveText('需要你处理4');
  const order = await page.locator('[data-team-group]').evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.teamGroup));
  expect(order).toEqual(['attention', 'running', 'next']);
  await expect(needs.locator('[data-team-task="failed"]')).toContainText('后端 · 失败 · 1 项测试未通过');

  // A request for a secret can only be opened.
  const secret = needs.locator('[data-team-approval="secret"]');
  await expect(secret.getByRole('button')).toHaveText(['打开会话']);
  await expect(teamPage(page)).not.toContainText('hidden-canary');
  await needs.locator('[data-team-approval="plain"] [data-team-decision="approve"]').click();
  await expect(needs.locator('[data-team-approval="plain"]')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __acpTest: { answers: string[][] } }).__acpTest.answers)).toEqual([['s-back', 'plain', 'yes']]);
  await expect(teamPage(page)).toBeVisible();

  await needs.locator('[data-team-task="failed"]').getByRole('button', { name: '重试' }).click();
  await expect(group(page, 'next').locator('[data-team-task="failed"]')).toBeVisible();
  const release = needs.locator('[data-team-task="waiting"]').getByRole('button', { name: '放行' });
  const confirm = page.locator('.confirmation-dialog');
  await release.click();
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(release).toBeVisible();
  await release.click();
  await confirm.getByRole('button', { name: '放行' }).click();
  await expect(needs.locator('[data-team-task="waiting"]')).toHaveCount(0);
  await expect(page.locator('[data-team-finished="completed"]')).toHaveText('已完成1');
});

test('the feed names its events itself, keeps instructions and long messages closed, and filters by member', async ({ page }) => {
  const detail = team([task('a', 'verifying', { claimedByMemberId: 'm1', startedAt: 1782000000000 })]);
  const long = 'Findings: ' + 'word '.repeat(1500) + 'the end';
  detail.mailbox = [
    message(1, 'handoff', 'Lead 任务拆解启动：检索与索引', 'Decompose the DAG', null, 'm0'),
    message(2, 'handoff', '待执行任务：Task a', 'ownedPaths: src', null, 'm1', 'a'),
    message(3, 'gate_feedback', '验证门禁未通过：Task a', '验证门禁未通过（第 1 次重试）', null, 'm1', 'a'),
    message(4, 'direct', 'Findings', long, 'm1', 'm0', 'a'),
  ];
  await open(page, detail);
  await rail(page).locator('[data-rail-team]').click();
  const feed = side(page).locator('[data-team-feed]');
  await expect(feed.locator('[data-team-activity]')).toHaveCount(5);
  await expect(teamPage(page)).not.toContainText(/门禁|DAG|ownedPaths|拆解启动|Lead/);
  await expect(feed.locator('[data-team-mail-item="msg-1"]')).toContainText('请团队负责人拆分目标');
  await expect(feed.locator('[data-team-mail-item="msg-3"]')).toContainText('验证未通过，已退回修改 Task a');
  await expect(feed.locator('[data-team-activity="task_started"]')).toContainText('后端');
  const item = feed.locator('[data-team-mail-item="msg-4"]');
  expect((await item.locator('[data-team-message-text]').innerText()).length).toBeLessThan(330);
  await item.getByRole('button', { name: '展开全文' }).click();
  await expect(item).toContainText('the end');
  await item.getByRole('button', { name: '收起' }).click();
  await expect(item).not.toContainText('the end');
  await side(page).getByRole('button', { name: '按成员筛选' }).click();
  await page.getByRole('option', { name: '规划' }).click();
  await expect(feed.locator('[data-team-activity]')).toHaveCount(2);
});

test('members stand under their team only, start from the list, and a failure stays with its member', async ({ page }) => {
  const detail = team([], ['s-lead', null, null]);
  detail.members[2].name = '复核'.repeat(20);
  await open(page, detail, [talk('solo', '单独的会话'), talk('s-lead', '规划会话')]);
  // A long name gives way, not the icon beside it.
  expect(await rail(page).locator('[data-rail-member="m2"] button > :first-child').first().evaluate((node) => node.getBoundingClientRect().width)).toBeGreaterThanOrEqual(18);
  await expect(rail(page).locator('[data-session-id="s-lead"]')).toContainText('规划');
  await expect(page.locator('[data-session-id="s-lead"]')).toHaveCount(1);
  await expect(page.locator('[data-group-kind="team"] ~ [data-group-kind]').first()).toContainText('单独的会话');
  await expect(rail(page).locator('[data-rail-member]')).toHaveCount(2);
  await expect(rail(page).locator('[data-rail-member="m1"]')).toContainText('未启动');
  await page.evaluate(() => {
    const api = (window as unknown as StubWindow).__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    let refused = false;
    api.invoke = async (command, args) => {
      if (command === 'team_launch_member' && !refused) { refused = true; throw { code: 'native_error', message: '工作树已被占用', action: '' }; }
      return invoke(command, args);
    };
  });
  await rail(page).locator('[data-rail-start-member="m1"]').click();
  await expect(rail(page).locator('[data-rail-member="m1"]')).toContainText('启动失败');
  await expect(rail(page).locator('[data-rail-member="m2"]')).toContainText('未启动');
  await rail(page).locator('[data-rail-member="m1"]').getByRole('button').first().click();
  await expect(side(page).locator('[data-team-launch-error="m1"]')).toContainText('工作树已被占用');
  await expect(group(page, 'attention').locator('[data-team-failed-start="m1"]')).toContainText('工作树已被占用');
  await rail(page).locator('[data-rail-start-member="m1"]').click();
  await expect(page.locator('[data-rail-member="m1"], [data-team-launch-error], [data-team-failed-start]')).toHaveCount(0);
  await expect(side(page).locator('[data-team-stop-member="m1"]')).toBeVisible();
  // Folding hides what is quiet.
  await rail(page).locator('[data-team-toggle]').click();
  await expect(rail(page).locator('[data-rail-member], [data-session-id]')).toHaveCount(0);
});

test('without any session left the list still has the team and starts its members', async ({ page }) => {
  await open(page, team([task('a', 'ready')]), []);
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
  await expect(rail(page).locator('[data-rail-member]')).toHaveCount(2);
  await rail(page).locator('[data-rail-team]').click();
  await expect(group(page, 'next')).toContainText('Task a');
  await page.locator('[data-stage-back]').click();
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
});

test('a look at a session and back keeps the open task, filters, scroll positions and drafts', async ({ page }) => {
  const tasks = Array.from({ length: 60 }, (_, n) => task('t' + String(n).padStart(2, '0'), n < 40 ? 'ready' : 'completed', { createdAt: n, goal: 'Goal '.repeat(500) }));
  const detail = team(tasks, ['s-lead', null]);
  detail.mailbox = Array.from({ length: 90 }, (_, n) => message(n, 'direct', '', 'Note ' + n, 'm0', 'm1'));
  await open(page, detail, [talk('solo', '单独的会话'), talk('s-lead', '规划会话')], { width: 1360, height: 700 });
  await rail(page).locator('[data-rail-team]').click();
  const list = page.locator('[data-team-tasks-panel]');
  const body = page.locator('[data-team-side-body]');
  const top = (part: typeof list) => part.evaluate((node) => node.scrollTop);
  const back = async () => {
    await rail(page).locator('[data-session-id="s-lead"]').click();
    await expect(page.locator('[data-pane-session="s-lead"]')).toBeVisible();
    await expect(teamPage(page)).toHaveCount(0);
    await page.getByRole('button', { name: '返回团队「检索与索引」' }).click();
    await expect(teamPage(page)).toBeVisible();
  };
  // The second page of the feed, both columns scrolled, and an unsent message.
  await expect(side(page).locator('[data-team-activity]')).toHaveCount(40);
  await side(page).locator('[data-team-feed-more]').click();
  await expect(side(page).locator('[data-team-activity]')).toHaveCount(80);
  await side(page).locator('[data-team-mailbox-input]').fill('Unsent words');
  await list.evaluate((node) => { node.scrollTop = 600; });
  await body.evaluate((node) => { node.scrollTop = 2600; });
  await expect.poll(() => top(body)).toBe(2600);
  await back();
  await expect(side(page).locator('[data-team-mailbox-input]')).toHaveValue('Unsent words');
  await expect.poll(() => top(list)).toBe(600);
  await expect.poll(() => top(body)).toBe(2600);

  // An open task with its own place, under a filter.
  await page.locator('[data-team-search]').fill('t1');
  const matches = group(page, 'matches').locator('[data-team-task]');
  await expect(matches).toHaveCount(10);
  await matches.nth(3).click();
  await expect(side(page).locator('[data-team-task-detail="t13"]')).toBeVisible();
  await body.evaluate((node) => { node.scrollTop = 120; });
  await expect.poll(() => top(body)).toBe(120);
  await back();
  await expect(page.locator('[data-team-search]')).toHaveValue('t1');
  await expect(matches).toHaveCount(10);
  await expect(page.locator('[data-team-task="t13"]')).toHaveAttribute('aria-current', 'true');
  await expect.poll(() => top(body)).toBe(120);

  // A half-written change of that task.
  await side(page).locator('[data-team-edit-task]').click();
  const title = side(page).getByRole('textbox', { name: '任务标题' });
  await title.fill('Renamed');
  await back();
  await expect(title).toHaveValue('Renamed');
  // Someone else changed the task meanwhile: the save is refused and the words stay.
  await page.evaluate(() => { (window as unknown as StubWindow).__featureStubState.teams.get('T')!.tasks.find((item) => item.id === 't13')!.updatedAt = 99; });
  await side(page).locator('[data-team-submit-task]').click();
  await expect(page.locator('[data-team-error]')).toContainText('任务已被修改');
  await expect(title).toHaveValue('Renamed');
});

test('more than 200 open tasks continue on request, and an update reads them from the start', async ({ page }) => {
  await open(page, team(Array.from({ length: 230 }, (_, n) => task('n' + n, 'ready', { createdAt: n }))));
  await rail(page).locator('[data-rail-team]').click();
  const rows = group(page, 'next').locator('[data-team-task]');
  await expect(rows).toHaveCount(200);
  await page.getByRole('button', { name: '还有 30 项' }).click();
  await expect(rows).toHaveCount(230);
  await page.evaluate(() => {
    const win = window as unknown as StubWindow;
    const { teams, teamCalls } = win.__featureStubState;
    teamCalls.length = 0;
    teams.get('T')!.tasks[229].status = 'in_progress';
    for (let n = 0; n < 30; n++) win.__emitFeatureEvent('cliora:team-updated', { teamId: 'T' });
  });
  await expect(group(page, 'running').locator('[data-team-task="n229"]')).toBeVisible();
  await expect(rows).toHaveCount(229);
  expect(await page.locator('[data-team-task]').evaluateAll((nodes) => new Set(nodes.map((node) => (node as HTMLElement).dataset.teamTask)).size)).toBe(230);
  const calls = await page.evaluate(() => (window as unknown as StubWindow).__featureStubState.teamCalls);
  expect(calls.filter((command) => command === 'team_get_overview')).toHaveLength(2);
});

test('at 720px the side lies over the list and gives the focus back', async ({ page }) => {
  await open(page, team([task('a', 'ready'), task('b', 'blocked', { dependsOn: ['a'] })]), undefined, { width: 720, height: 760 });
  await openPaneMenuItem(page, '团队工作区');
  const row = page.locator('[data-team-task="b"]');
  await row.click();
  const panel = page.locator('[data-side-panel]');
  await expect(panel).toHaveCSS('width', '720px');
  await expect(panel).toContainText('Task a');
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(row).toBeFocused();
  await expect(teamPage(page)).toBeVisible();
});
