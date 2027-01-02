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
const activity = (page: Page) => page.locator('[data-team-activity-panel]');
const commandBar = (page: Page) => page.locator('[data-team-command-bar]');
const roster = (page: Page) => page.locator('[data-team-members-panel]');
const teamPage = (page: Page) => page.locator('[data-stage-page="team"]');
const rail = (page: Page) => page.locator('[data-group="team:T"]');
const switchTab = (page: Page, name: '总览' | '看板' | '关系图' | '变更') => teamPage(page).getByRole('radio', { name }).click();
const openActivityDrawer = async (page: Page) => {
  const inlineBtn = teamPage(page).locator('[data-team-open-activity-inline]');
  if (await inlineBtn.isVisible()) {
    await inlineBtn.click();
  } else {
    await teamPage(page).getByRole('button', { name: '团队操作' }).click();
    await page.getByRole('menu', { name: '团队操作' }).locator('[data-team-open-activity]').click();
  }
  await expect(activity(page)).toBeVisible();
};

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
  // Compact strip shows top 3 items by default and folds overflow behind an inline toggle.
  await expect(needs.locator('li')).toHaveCount(3);
  await expect(needs.locator('[data-team-attention-toggle]')).toHaveText('展开其余 1 项');
  await needs.locator('[data-team-attention-toggle]').click();
  await expect(needs.locator('li')).toHaveCount(4);
  const order = await page.locator('[data-team-group]').evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.teamGroup));
  expect(order).toEqual(['attention', 'running', 'next']);
  await expect(needs.locator('[data-team-task="failed"]')).toContainText('后端 · 失败 · 1 项测试未通过');
  await expect(needs.locator('[data-team-approval="plain"] [data-request-content]')).toHaveAttribute('data-compact', 'true');

  // A request for a secret can never be approved or denied inline; only preview/jump is allowed.
  const secret = needs.locator('[data-team-approval="secret"]');
  await expect(secret.locator('[data-team-decision]')).toHaveCount(0);
  await expect(secret.locator('[data-team-open-request]')).toBeVisible();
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

test('the feed names its events itself, keeps instructions and long messages closed, filters invalid timestamps and filters by member', async ({ page }) => {
  const detail = team([task('a', 'verifying', { claimedByMemberId: 'm1', startedAt: 5 })]);
  const long = 'Findings: ' + 'word '.repeat(1500) + 'the end';
  detail.mailbox = [
    message(1, 'handoff', 'Lead 任务拆解启动：检索与索引', 'Decompose the DAG', null, 'm0'),
    message(2, 'handoff', '待执行任务：Task a', 'ownedPaths: src', null, 'm1', 'a'),
    message(3, 'gate_feedback', '验证门禁未通过：Task a', '验证门禁未通过（第 1 次重试）', null, 'm1', 'a'),
    message(4, 'direct', 'Findings', long, 'm1', 'm0', 'a'),
  ];
  await open(page, detail);
  await rail(page).locator('[data-rail-team]').click();
  await openActivityDrawer(page);
  const feed = activity(page).locator('[data-team-feed]');
  // Mechanical system/dispatch handoff messages are folded by default and expandable on demand.
  await expect(feed.locator('[data-team-activity]')).toHaveCount(3);
  await activity(page).locator('[data-team-activity-system-toggle]').click();
  await expect(feed.locator('[data-team-activity]')).toHaveCount(5);
  await expect(teamPage(page)).not.toContainText(/门禁|DAG|ownedPaths|拆解启动|Lead/);
  // Invalid timestamps (e.g. startedAt: 5) never render absurd relative ages like 20,819天前.
  await expect(feed.locator('[data-team-activity="task_started"] time')).toHaveCount(0);
  await expect(feed).not.toContainText(/20,\d+天前|1970/);
  await expect(feed.locator('[data-team-mail-item="msg-1"] time')).toHaveCount(1);
  await expect(feed.locator('[data-team-mail-item="msg-1"]')).toContainText('请团队负责人拆分目标');
  await expect(feed.locator('[data-team-mail-item="msg-3"]')).toContainText('验证未通过，已退回修改 Task a');
  await expect(feed.locator('[data-team-activity="task_started"]')).toContainText('后端');
  const item = feed.locator('[data-team-mail-item="msg-4"]');
  expect((await item.locator('[data-team-message-text]').innerText()).length).toBeLessThan(330);
  await item.getByRole('button', { name: '展开全文' }).click();
  await expect(item).toContainText('the end');
  await item.getByRole('button', { name: '收起' }).click();
  await expect(item).not.toContainText('the end');
  await activity(page).getByRole('button', { name: '按成员筛选' }).click();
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
  await expect(page.locator('[data-rail-teams-section] ~ [data-group-kind]').first()).toContainText('单独的会话');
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
  await expect(side(page).locator('[data-team-member-inspector="m1"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(roster(page).locator('[data-team-launch-error="m1"]')).toContainText('工作树已被占用');
  await expect(group(page, 'attention').locator('[data-team-failed-start="m1"]')).toContainText('工作树已被占用');
  await rail(page).locator('[data-rail-start-member="m1"]').click();
  await expect(page.locator('[data-rail-member="m1"], [data-team-launch-error], [data-team-failed-start]')).toHaveCount(0);
  await expect(roster(page).locator('[data-team-stop-member="m1"]')).toBeVisible();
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
  const drawerBody = page.locator('[data-team-side-body]');
  const top = (part: typeof list) => part.evaluate((node) => node.scrollTop);
  const back = async () => {
    if (await side(page).isVisible()) await page.keyboard.press('Escape');
    await rail(page).locator('[data-session-id="s-lead"]').click();
    await expect(page.locator('[data-pane-session="s-lead"]')).toBeVisible();
    await expect(teamPage(page)).toHaveCount(0);
    await page.getByRole('button', { name: '返回团队「检索与索引」' }).click();
    await expect(teamPage(page)).toBeVisible();
  };
  // An unsent message in the permanent bottom command bar + second page of activity drawer survive switching to a session and back.
  await commandBar(page).locator('[data-team-mailbox-input]').fill('Unsent words');
  await openActivityDrawer(page);
  await expect(activity(page).locator('[data-team-activity]')).toHaveCount(40);
  await activity(page).locator('[data-team-feed-more]').click();
  await expect(activity(page).locator('[data-team-activity]')).toHaveCount(80);
  await drawerBody.evaluate((node) => { node.scrollTop = 1800; });
  await expect.poll(() => top(drawerBody)).toBe(1800);
  await back();
  await expect(commandBar(page).locator('[data-team-mailbox-input]')).toHaveValue('Unsent words');
  await openActivityDrawer(page);
  await expect(activity(page).locator('[data-team-activity]')).toHaveCount(80);
  await expect.poll(() => top(drawerBody)).toBe(1800);
  await page.keyboard.press('Escape');

  // Overview scroll, search filter, and open task drawer.
  await list.evaluate((node) => { node.scrollTop = 600; });
  await expect.poll(() => top(list)).toBe(600);
  await back();
  await expect.poll(() => top(list)).toBe(600);

  await page.locator('[data-team-search]').fill('t1');
  const matches = group(page, 'matches').locator('[data-team-task]');
  await expect(matches).toHaveCount(10);
  await matches.nth(3).click();
  await expect(side(page).locator('[data-team-task-detail="t13"]')).toBeVisible();
  await drawerBody.evaluate((node) => { node.scrollTop = 120; });
  await expect.poll(() => top(drawerBody)).toBe(120);
  await back();
  await expect(page.locator('[data-team-search]')).toHaveValue('t1');
  await expect(matches).toHaveCount(10);
  await expect(page.locator('[data-team-task="t13"]')).toBeVisible();

  // A half-written change of that task survives switching to a session and back.
  await matches.nth(3).click();
  await side(page).locator('[data-team-edit-task]').click();
  const title = side(page).getByRole('textbox', { name: '任务标题' });
  await title.fill('Renamed');
  await back();
  await matches.nth(3).click();
  await side(page).locator('[data-team-edit-task]').click();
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

type Sent = { toMemberId: string | null; kind: string; body: string };
/** Records the writes and lets a test hold, refuse or release the next one. */
async function holdWrites(page: Page, command: string) {
  await page.evaluate((held) => {
    const win = window as unknown as StubWindow & { __writes: Array<Record<string, unknown>>; __hold: boolean; __answer: (failure?: string) => void };
    const api = win.__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    win.__writes = [];
    win.__hold = false;
    api.invoke = async (name, args) => {
      if (name !== held) return invoke(name, args);
      win.__writes.push(structuredClone(args ?? {}));
      if (win.__hold) {
        const failure = await new Promise<string | undefined>((resolve) => { win.__answer = resolve; });
        if (failure) throw { code: 'native_error', message: failure, action: '' };
      }
      return invoke(name, args);
    };
  }, command);
  return {
    hold: (on: boolean) => page.evaluate((value) => { (window as unknown as { __hold: boolean }).__hold = value; }, on),
    answer: (failure?: string) => page.evaluate((value) => (window as unknown as { __answer: (failure?: string) => void }).__answer(value), failure),
    writes: () => page.evaluate(() => (window as unknown as { __writes: Array<Record<string, unknown>> }).__writes),
  };
}
const words = (page: Page) => commandBar(page).locator('[data-team-mailbox-input]');
const sendButton = (page: Page) => commandBar(page).locator('[data-team-mailbox-send]');
const recipientOf = (page: Page) => commandBar(page).getByRole('button', { name: '收件人' });

test('@ offers the members to the keyboard, and the chosen one is the recipient', async ({ page }) => {
  const detail = team([], [null, null, null]);
  detail.members[2].name = '后端';
  detail.members[2].role = '夜间值守';
  await open(page, detail);
  await rail(page).locator('[data-rail-team]').click();
  const wire = await holdWrites(page, 'team_send_message');
  const list = commandBar(page).locator('[data-team-mentions]');
  const options = list.getByRole('option');
  // Command bar defaults to Team Lead when present.
  await expect(recipientOf(page)).toContainText('规划');
  await words(page).pressSequentially('see a@');
  await expect(list).toHaveCount(0);
  await words(page).fill('');
  await words(page).pressSequentially('请@');
  await expect(options).toHaveText(['规划', '后端#2', '后端夜间值守', '全队']);
  const starts = await options.locator('[data-name]').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().left - node.parentElement!.getBoundingClientRect().left));
  expect(Math.max(...starts)).toBeLessThan(48);
  await page.keyboard.press('ArrowUp');
  await expect(options.nth(3)).toHaveAttribute('aria-selected', 'true');
  // Escape closes the list and nothing else; the next @ opens it again.
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(words(page)).toBeFocused();
  await expect(words(page)).toHaveValue('请@');
  await words(page).fill('');
  await words(page).pressSequentially('请@后');
  await expect(options).toHaveCount(2);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(words(page)).toHaveValue('请@后端 ');
  await expect(list).toHaveCount(0);
  await expect(recipientOf(page)).toContainText('后端');
  await expect(recipientOf(page)).toHaveAttribute('data-value', 'm2');
  await page.keyboard.type('看一下');
  await sendButton(page).click();
  await expect(words(page)).toHaveValue('');
  expect((await wire.writes() as Sent[]).map(({ toMemberId, kind, body }) => [toMemberId, kind, body])).toEqual([['m2', 'direct', '请@后端 看一下']]);
  // It was the recipient of that message only; default returns to Lead.
  await expect(recipientOf(page)).toContainText('规划');
});

test('an input method that composes neither opens the list nor chooses from it', async ({ page }) => {
  await open(page, team([]));
  await rail(page).locator('[data-rail-team]').click();
  const list = commandBar(page).locator('[data-team-mentions]');
  await words(page).focus();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: '@后', selectionStart: 2, selectionEnd: 2 });
  await expect(words(page)).toHaveValue('@后');
  await expect(list).toHaveCount(0);
  await page.keyboard.insertText('@后');
  await expect(list.getByRole('option')).toHaveText(['后端']);
  await words(page).dispatchEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true });
  await expect(words(page)).toHaveValue('@后');
  await page.keyboard.press('Tab');
  await expect(words(page)).toHaveValue('@后端 ');
  await cdp.detach();
});

test('a typed name decides the recipient, and an unclear one is asked about before anything is sent', async ({ page }) => {
  await open(page, team([], [null, null, null]));
  await rail(page).locator('[data-rail-team]').click();
  const wire = await holdWrites(page, 'team_send_message');
  const targets = async () => (await wire.writes() as Sent[]).map((item) => item.toMemberId);
  const who = commandBar(page).locator('[data-team-mail-who]');
  await words(page).fill('@后端 please check');
  await expect(recipientOf(page)).toHaveText('后端');
  await sendButton(page).click();
  await expect.poll(targets).toEqual(['m1']);
  await expect(words(page)).toHaveValue('');

  await words(page).fill('@后段 please check');
  await expect(recipientOf(page)).toHaveText('选择收件人');
  await sendButton(page).click();
  await expect(who).toContainText('没有叫「后段」的成员');
  expect(await targets()).toHaveLength(1);
  await who.getByRole('button', { name: '发给「全队」' }).click();
  await expect.poll(targets).toEqual(['m1', null]);
  await expect(who).toHaveCount(0);
  await expect(words(page)).toHaveValue('');

  await words(page).fill('@规划 @复核 please check');
  await sendButton(page).click();
  await expect(who.getByRole('button')).toHaveText(['发给「规划」', '发给「复核」', '发给「全队」']);
  // The list of recipients answers the same question.
  await recipientOf(page).click();
  await page.getByRole('option', { name: '复核' }).click();
  await expect(who).toHaveCount(0);
  await sendButton(page).click();
  await expect.poll(targets).toEqual(['m1', null, 'm2']);
  await expect(words(page)).toHaveValue('');
  await expect(recipientOf(page)).toHaveText('复核');
  await words(page).fill('Mail a@example.com about src/@types/x.ts');
  await sendButton(page).click();
  await expect.poll(targets).toEqual(['m1', null, 'm2', 'm2']);
});

test('at 720px Escape closes the list of members and stays on the team page', async ({ page }) => {
  await open(page, team([]), undefined, { width: 720, height: 760 });
  await openPaneMenuItem(page, '团队工作区');
  await words(page).pressSequentially('@');
  const list = commandBar(page).locator('[data-team-mentions]');
  await expect(list).toBeVisible();
  await expect.poll(() => list.evaluate((node) => { const { left, right } = node.getBoundingClientRect(); return left >= 0 && right <= window.innerWidth; })).toBe(true);
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(teamPage(page)).toBeVisible();
  await expect(words(page)).toHaveValue('@');
});

test('a limit that is near is said once, with what is left and the way to change it', async ({ page }) => {
  const detail = team([task('a', 'ready')]);
  Object.assign(detail.team, { autoWakeCount: 1, config: { maxTotalWakes: 2 }, costBudgetUsd: 10 });
  await open(page, detail);
  await rail(page).locator('[data-rail-team]').click();
  await expect(group(page, 'next')).toContainText('Task a');
  const near = teamPage(page).locator('[data-team-limit-near]');
  const change = (patch: Record<string, unknown>) => page.evaluate((next) => {
    const win = window as unknown as StubWindow;
    Object.assign(win.__featureStubState.teams.get('T')!.team, next);
    win.__emitFeatureEvent('cliora:team-updated', { teamId: 'T' });
  }, patch);
  await expect(near).toHaveCount(0);
  await change({ autoWakeCount: 19, config: { maxTotalWakes: 20 }, estimatedCostUsd: 9.9 });
  await expect(near).toHaveCount(1);
  await expect(near).toContainText('还可自动唤醒 1 次（已用 19 / 20） · 费用还剩 $0.10（已用 $9.90 / $10.00）');
  await near.getByRole('button', { name: '调整上限' }).click();
  const limit = side(page).locator('[data-team-limit="maxTotalWakes"]');
  await expect(limit).toBeFocused();
  await limit.fill('100');
  await side(page).locator('[data-team-save-limits]').click();
  await expect(near).toContainText('费用还剩');
  await expect(near).not.toContainText('自动唤醒');
  await change({ autoWakeCount: 100 });
  await expect(teamPage(page).locator('[data-team-waits="limit"]')).toHaveCount(1);
  await expect(near).toHaveCount(0);
  await change({ config: {}, costBudgetUsd: null });
  await expect(teamPage(page).locator('[data-team-waits], [data-team-limit-near]')).toHaveCount(0);
});

test('a message under way is still under way after a look at a session, and is never sent twice', async ({ page }) => {
  await open(page, team([], ['s-lead', null]), [talk('solo', '单独的会话'), talk('s-lead', '规划会话')]);
  await rail(page).locator('[data-rail-team]').click();
  const wire = await holdWrites(page, 'team_send_message');
  const away = async () => {
    await rail(page).locator('[data-session-id="s-lead"]').click();
    await expect(teamPage(page)).toHaveCount(0);
  };
  const back = async () => {
    await page.getByRole('button', { name: '返回团队「检索与索引」' }).click();
    await expect(words(page)).toBeVisible();
  };
  const sending = commandBar(page).locator('[data-team-mail-sending]');
  await wire.hold(true);
  await words(page).fill('Once only');
  await sendButton(page).click();
  await away();
  await back();
  await expect(words(page)).toHaveValue('Once only');
  await expect(sendButton(page)).toBeDisabled();
  await expect(sending).toHaveText('正在发送…');
  await wire.answer();
  await expect(words(page)).toHaveValue('');
  await expect(sending).toHaveCount(0);
  await openActivityDrawer(page);
  await expect(activity(page).locator('[data-team-mail-item]')).toHaveCount(1);
  await page.keyboard.press('Escape');

  // It ends while the page is away: refused, then sent.
  await words(page).fill('Try again');
  await sendButton(page).click();
  await away();
  await wire.answer('网络已断开');
  await back();
  await expect(words(page)).toHaveValue('Try again');
  await expect(commandBar(page).locator('[data-team-error]')).toContainText('未能发送，内容已保留。');
  await expect(commandBar(page).locator('[data-team-error]')).toContainText('网络已断开');
  await sendButton(page).click();
  await away();
  await wire.answer();
  await back();
  await expect(words(page)).toHaveValue('');
  await expect(commandBar(page).locator('[data-team-error]')).toHaveCount(0);

  // What is typed meanwhile is the next message.
  await words(page).fill('First');
  await sendButton(page).click();
  await expect(sending).toBeVisible();
  await words(page).press('End');
  await words(page).pressSequentially(' and second');
  await wire.answer();
  await expect(words(page)).toHaveValue('and second');
  expect((await wire.writes() as Sent[]).map((item) => item.body)).toEqual(['Once only', 'Try again', 'Try again', 'First']);
});

for (const kind of ['new', 'existing'] as const) test(`the save of ${kind === 'new' ? 'a new' : 'an existing'} task outlasts the page and happens once`, async ({ page }) => {
  await open(page, team([task('a', 'ready')], ['s-lead', null]), [talk('solo', '单独的会话'), talk('s-lead', '规划会话')]);
  await rail(page).locator('[data-rail-team]').click();
  const wire = await holdWrites(page, kind === 'new' ? 'team_create_tasks' : 'team_update_task');
  const title = side(page).getByRole('textbox', { name: '任务标题' });
  const save = side(page).locator('[data-team-submit-task]');
  const away = async () => {
    if (await side(page).isVisible()) await page.keyboard.press('Escape');
    await rail(page).locator('[data-session-id="s-lead"]').click();
    await expect(teamPage(page)).toHaveCount(0);
  };
  const back = async () => {
    await page.getByRole('button', { name: '返回团队「检索与索引」' }).click();
    await expect(teamPage(page)).toBeVisible();
  };
  const openEditor = async (expectInFlight = false) => {
    if (kind === 'new') await page.locator('[data-team-toggle-add-task]').click();
    else {
      await page.locator('[data-team-task="a"]').click();
      if (!expectInFlight) await side(page).locator('[data-team-edit-task]').click();
    }
  };
  await wire.hold(true);
  await openEditor();
  await title.fill('Saved once');
  await save.click();
  await away();
  await wire.answer('磁盘已满');
  await back();
  await openEditor();
  await expect(title).toHaveValue('Saved once');
  await expect(page.locator('[data-team-error]')).toContainText('磁盘已满');
  await save.click();
  await away();
  await back();
  await openEditor(true);
  await expect(title).toHaveValue('Saved once');
  await expect(save).toBeDisabled();
  await wire.answer();
  await expect(title).toHaveCount(0);
  await expect(page.locator('[data-team-group="next"] [data-team-task]').filter({ hasText: 'Saved once' })).toHaveCount(1);
  expect(await wire.writes()).toHaveLength(2);
});

test('the list of members opens while typing only, and a name before a dot is asked about', async ({ page }) => {
  await open(page, team([], [null, null, null]));
  await rail(page).locator('[data-rail-team]').click();
  const wire = await holdWrites(page, 'team_send_message');
  const list = commandBar(page).locator('[data-team-mentions]');
  await words(page).pressSequentially('第一行');
  await words(page).press('Shift+Enter');
  await words(page).pressSequentially('@后');
  await expect(list).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(words(page)).toHaveValue('第一行\n@后端 ');
  const caret = () => words(page).evaluate((node) => (node as HTMLTextAreaElement).selectionStart);
  // Out of the name and into it again: the arrows still move the caret, and Enter breaks the line.
  await words(page).evaluate((node) => { (node as HTMLTextAreaElement).setSelectionRange(4, 4); });
  for (const key of ['ArrowRight', 'ArrowRight']) await page.keyboard.press(key);
  await expect(list).toHaveCount(0);
  expect(await caret()).toBe(6);
  await page.keyboard.press('ArrowUp');
  expect(await caret()).toBeLessThan(4);
  await page.keyboard.press('ArrowDown');
  await expect(list).toHaveCount(0);
  await page.keyboard.press('Shift+Enter');
  expect((await words(page).inputValue()).split('\n')).toHaveLength(3);
  await words(page).fill('');
  await words(page).pressSequentially('@后');
  await expect(list).toBeVisible();

  await words(page).fill('@后端.Please check');
  await sendButton(page).click();
  await expect(commandBar(page).locator('[data-team-mail-who="unsure"]')).toContainText('「@后端」可能是成员，也可能是文件或包名');
  expect(await wire.writes()).toEqual([]);
  await commandBar(page).getByRole('button', { name: '发给「后端」' }).click();
  await expect(words(page)).toHaveValue('');
  await words(page).fill('@后端.请看一下');
  await sendButton(page).click();
  await expect.poll(async () => (await wire.writes() as Sent[]).map((item) => item.toMemberId)).toEqual(['m1', 'm1']);
});

const graphNode = (page: Page, id: string) => page.locator(`[data-graph-node="${id}"]`);
const reads = (page: Page, command: string) => page.evaluate((name) => (window as unknown as StubWindow).__featureStubState.teamCalls.filter((item) => item === name).length, command);
const chain = () => [
  task('a', 'completed'), task('b', 'in_progress', { dependsOn: ['a'], claimedByMemberId: 'm1', startedAt: 5, goal: 'Goal of b' }),
  task('c', 'failed', { dependsOn: ['a'], assignedMemberId: 'm0' }), task('d', 'blocked', { dependsOn: ['b', 'c'] }),
];

test('the graph is read only while it is shown, opens the same details, and is remembered', async ({ page }) => {
  await open(page, team(chain(), ['s-lead', null]), [talk('solo', '单独的会话'), talk('s-lead', '规划会话')]);
  await rail(page).locator('[data-rail-team]').click();
  await expect(group(page, 'running')).toBeVisible();
  expect(await reads(page, 'team_get_graph')).toBe(0);
  await switchTab(page, '关系图');
  await expect(page.locator('[data-graph-node]')).toHaveCount(4);
  // What needs the user stays above it.
  await expect(group(page, 'attention').locator('[data-team-task="c"]')).toBeVisible();
  await expect(page.locator('[data-team-search], [data-team-group="running"]')).toHaveCount(0);
  await graphNode(page, 'b').click();
  const panel = page.locator('[data-side-panel]');
  await expect(panel.locator('[data-team-task-detail="b"]')).toContainText('Goal of b');
  await expect(graphNode(page, 'd')).toHaveAttribute('data-relation', 'after');

  // With the keyboard: Escape closes the drawer back to the node, arrow moves, Enter opens detail, link follows, Escape restores to the linked node.
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(graphNode(page, 'b')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(graphNode(page, 'd')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel.locator('[data-team-task-detail="d"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(graphNode(page, 'd')).toBeFocused();
  await page.keyboard.press('Enter');
  await panel.locator('[data-team-dep="c"]').press('Enter');
  await expect(panel.locator('[data-team-task-detail="c"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(graphNode(page, 'c')).toBeFocused();

  // Kept over a look at a session; the overview does not read the graph.
  await rail(page).locator('[data-session-id="s-lead"]').click();
  await page.getByRole('button', { name: '返回团队「检索与索引」' }).click();
  await expect(graphNode(page, 'b')).toBeVisible();
  await switchTab(page, '总览');
  await expect(group(page, 'running')).toBeVisible();
  const before = await reads(page, 'team_get_graph');
  await page.evaluate(() => (window as unknown as StubWindow).__emitFeatureEvent('cliora:team-updated', { teamId: 'T' }));
  const overviews = await reads(page, 'team_get_overview');
  await expect.poll(() => reads(page, 'team_get_overview')).toBeGreaterThan(overviews - 1);
  expect(await reads(page, 'team_get_graph')).toBe(before);
});

const many = (count: number) => Array.from({ length: count }, (_, n) => task('t' + String(n).padStart(3, '0'), n % 5 ? 'pending' : 'in_progress', {
  createdAt: n, claimedByMemberId: n % 5 ? null : 'm1', dependsOn: [1 + (n * 7) % 11, 3 + (n * 13) % 17].filter((step, at, all) => n % 9 && n >= step && all.indexOf(step) === at).map((step) => 't' + String(n - step).padStart(3, '0')),
}));

test('an update redraws the graph in place, and it opens again where it was left', async ({ page }) => {
  await open(page, team(many(80), ['s-lead', null]), [talk('solo', '单独的会话'), talk('s-lead', '规划会话')]);
  await rail(page).locator('[data-rail-team]').click();
  await switchTab(page, '关系图');
  const view = page.locator('[data-team-graph] > div').last();
  await page.getByRole('button', { name: /恢复原始大小/ }).click();
  await view.evaluate((node) => node.scrollTo(500, 260));
  const middle = () => view.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
    const near = [...node.querySelectorAll('[data-graph-node]')].map((item) => ({ id: item.getAttribute('data-graph-node')!, box: item.getBoundingClientRect() }))
      .sort((a, b) => Math.abs(a.box.x + a.box.width / 2 - x) + Math.abs(a.box.y + a.box.height / 2 - y) - Math.abs(b.box.x + b.box.width / 2 - x) - Math.abs(b.box.y + b.box.height / 2 - y))[0];
    return near.id;
  });
  const id = await middle();
  const place = async () => { const box = (await graphNode(page, id).boundingBox())!; return [Math.round(box.x), Math.round(box.y)]; };
  const old = await place();
  // A new first step and a new state: nothing was chosen, and what is looked at does not move.
  await page.evaluate(() => {
    const win = window as unknown as StubWindow;
    const { tasks } = win.__featureStubState.teams.get('T')!;
    for (const [n, item] of tasks.entries()) if (!item.dependsOn.length && n < 40) item.dependsOn = ['new'];
    tasks.push({ ...tasks[0], id: 'new', title: 'New first step', status: 'ready', dependsOn: [] });
    tasks[5].status = 'verifying';
    win.__emitFeatureEvent('cliora:team-updated', { teamId: 'T' });
  });
  await expect(graphNode(page, 'new')).toHaveCount(1);
  await expect(graphNode(page, 't005')).toContainText('验证中');
  const now = await place();
  expect(Math.abs(now[0] - old[0]) + Math.abs(now[1] - old[1])).toBeLessThanOrEqual(2);

  await rail(page).locator('[data-session-id="s-lead"]').click();
  await page.getByRole('button', { name: '返回团队「检索与索引」' }).click();
  await expect(graphNode(page, id)).toBeVisible();
  await expect.poll(place).toEqual(now);
});

test('at 720px the details lie over the graph and give the focus back to the task', async ({ page }) => {
  await open(page, team(chain()), undefined, { width: 720, height: 760 });
  await openPaneMenuItem(page, '团队工作区');
  await switchTab(page, '关系图');
  await graphNode(page, 'd').focus();
  await page.keyboard.press('Enter');
  const panel = page.locator('[data-side-panel]');
  await expect(panel.locator('[data-team-task-detail="d"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(graphNode(page, 'd')).toBeFocused();
  await page.keyboard.press('Enter');
  await panel.locator('[data-team-dep="b"]').click();
  await expect(panel.locator('[data-team-task-detail="b"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(graphNode(page, 'b')).toBeFocused();
});

test('200 tasks are read and drawn within 300 ms of the choice', async ({ page }) => {
  await open(page, team(many(200)));
  await rail(page).locator('[data-rail-team]').click();
  await expect(group(page, 'next')).toBeVisible();
  const times = await page.evaluate(async () => {
    const radio = (name: string) => [...document.querySelectorAll<HTMLElement>('[data-stage-page="team"] [role="radio"]')].find((item) => item.textContent === name)!;
    const painted = () => new Promise<void>((resolve) => { requestAnimationFrame(() => { setTimeout(resolve); }); });
    const list: number[] = [];
    for (let round = 0; round < 5; round++) {
      const start = performance.now();
      radio('关系图').click();
      while (document.querySelectorAll('[data-graph-node]').length < 200) await painted();
      await painted();
      list.push(Math.round(performance.now() - start));
      radio('总览').click();
      await painted();
    }
    return list;
  });
  console.log(`graph of 200 tasks, from the click over the read to the paint: ${times.join(', ')} ms`);
  expect(Math.min(...times)).toBeLessThan(300);
});

test('expanded attention strip stays height-capped and scrollable across overview, board and changes views', async ({ page }) => {
  const tasks = [
    ...Array.from({ length: 8 }, (_, n) => task('fail-' + n, 'failed', { assignedMemberId: 'm1', statusReason: '测试未通过 #' + n })),
    task('run-1', 'in_progress', { claimedByMemberId: 'm1', startedAt: 1782000000000 }),
    task('next-1', 'ready'),
  ];
  await open(page, team(tasks, ['s-lead', 's-back']), [talk('solo', '单独的会话'), talk('s-lead', '规划会话'), talk('s-back', '后端会话')], { width: 720, height: 640 });
  await openPaneMenuItem(page, '团队工作区');
  const needs = page.locator('[data-team-needs]');
  await needs.locator('[data-team-attention-toggle]').click();
  await expect(needs.locator('li')).toHaveCount(8);

  const checkCapped = async () => needs.evaluate((el) => {
    const parent = el.parentElement!.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return { ratio: box.height / parent.height, scrollable: el.scrollHeight > el.clientHeight };
  });
  const overviewMetrics = await checkCapped();
  expect(overviewMetrics.ratio).toBeLessThanOrEqual(0.38);
  expect(overviewMetrics.scrollable).toBe(true);
  expect((await page.locator('[data-team-tasks-panel]').boundingBox())!.height).toBeGreaterThan(150);
  // Last attention item can be scrolled into view inside the capped strip.
  await needs.locator('[data-team-task="fail-7"]').scrollIntoViewIfNeeded();
  await expect(needs.locator('[data-team-task="fail-7"]')).toBeInViewport();

  await switchTab(page, '看板');
  const boardMetrics = await checkCapped();
  expect(boardMetrics.ratio).toBeLessThanOrEqual(0.38);
  expect(boardMetrics.scrollable).toBe(true);
  await expect(commandBar(page).locator('[data-team-mailbox-input]')).toBeInViewport();

  await switchTab(page, '变更');
  const changesMetrics = await checkCapped();
  expect(changesMetrics.ratio).toBeLessThanOrEqual(0.38);
  expect(changesMetrics.scrollable).toBe(true);
  expect((await page.locator('[data-team-changes]').boundingBox())!.height).toBeGreaterThan(150);
});

test('wide-screen drawer fallback focus lands on the active tab when the opener or task disappears, and member jump clears stale drawers', async ({ page }) => {
  const detail = team(chain(), ['s-lead', null]);
  Object.assign(detail.team, { autoWakeCount: 19, config: { maxTotalWakes: 20 } });
  await open(page, detail, [talk('solo', '单独的会话'), talk('s-lead', '规划会话')], { width: 1360, height: 900 });
  await rail(page).locator('[data-rail-team]').click();

  // On wide screen (inlineTabs === true), removing the opener in changes view falls back to the active tab radio.
  await switchTab(page, '变更');
  await teamPage(page).locator('[data-team-limit-near]').getByRole('button', { name: '调整上限' }).click();
  const limit = side(page).locator('[data-team-limit="maxTotalWakes"]');
  await expect(limit).toBeFocused();
  await limit.fill('100');
  await side(page).locator('[data-team-save-limits]').click();
  await expect(teamPage(page).locator('[data-team-limit-near]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-side-panel]')).toHaveCount(0);
  await expect(teamPage(page).getByRole('radio', { name: '变更' })).toBeFocused();

  // In graph view, closing a drawer whose task was deleted falls back to the active tab radio instead of document.body.
  await switchTab(page, '关系图');
  await graphNode(page, 'b').click();
  await expect(side(page).locator('[data-team-task-detail="b"]')).toBeVisible();
  await page.evaluate(() => {
    const win = window as unknown as StubWindow;
    const current = win.__featureStubState.teams.get('T')!;
    current.tasks = current.tasks.filter((item) => item.id !== 'b');
    win.__emitFeatureEvent('cliora:team-updated', { teamId: 'T' });
  });
  await expect(graphNode(page, 'b')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-side-panel]')).toHaveCount(0);
  await expect(teamPage(page).getByRole('radio', { name: '关系图' })).toBeFocused();

  // Opening a rail member row replaces any stale goal/usage drawer with that member's inspector.
  await teamPage(page).getByRole('button', { name: '团队操作' }).click();
  await page.locator('[data-team-open-goal]').click();
  await expect(side(page).locator('[data-team-goal-detail]')).toBeVisible();
  await rail(page).locator('[data-rail-member="m1"] button').first().evaluate((button) => (button as HTMLButtonElement).click());
  await expect(roster(page)).toBeVisible();
  await expect(side(page).locator('[data-team-goal-detail]')).toHaveCount(0);
  await expect(side(page).locator('[data-team-member-inspector="m1"]')).toBeVisible();
});

test('restart-interrupted safe standby supports one-click team recovery with native resume, graceful degradation, and missing-worktree report', async ({ page }) => {
  const detail = team(
    [
      task('t-paused', 'paused', { claimedByMemberId: 'm1', statusReason: '应用重启已暂停' }),
      task('t-verify', 'verifying', { claimedByMemberId: 'm0', startedAt: 100 }),
    ],
    [null, null, null],
  );
  detail.team.status = 'paused';
  detail.team.pauseReason = '应用重启，团队处于安全待命状态';
  detail.team.config = { preRestartActive: true, orchestrationMode: 'auto' };
  detail.members[0].status = 'paused';
  detail.members[0].nativeSessionId = 'native-lead-1';
  detail.members[0].lastSessionId = 'old-lead-1';
  detail.members[1].status = 'paused';
  detail.members[1].nativeSessionId = 'degrade';
  detail.members[1].lastSessionId = 'old-worker-1';
  detail.members[1].sharedDirectory = false;
  detail.members[1].worktreePath = '/workspace/.wt/m1';
  detail.members[2].status = 'paused';
  detail.members[2].nativeSessionId = 'native-rev-1';
  detail.members[2].sharedDirectory = false;
  detail.members[2].worktreePath = '/workspace/.wt/__missing__';

  await open(page, detail);
  await rail(page).locator('[data-rail-team]').click();

  await expect(teamPage(page).locator('[data-team-status="interrupted"]')).toBeVisible();
  await expect(teamPage(page).locator('[data-team-waits="interrupted"]')).toBeVisible();
  await expect(roster(page).locator('[data-team-member-card="m0"] [data-team-member-status="interrupted_resumable"]')).toBeVisible();

  await teamPage(page).locator('[data-team-recover]').click();
  await expect(teamPage(page).locator('[data-team-status="active"]')).toBeVisible();
  await expect(teamPage(page).locator('[data-team-recovery-report]')).toBeVisible();
  await expect(teamPage(page).locator('[data-team-recovery-report]')).toContainText('已续接 1 名成员');
  await expect(teamPage(page).locator('[data-team-recovery-report]')).toContainText('1 名成员已带入断点摘要重启');
  await expect(teamPage(page).locator('[data-team-recovery-report]')).toContainText('工作树目录不存在');
  // Paused task was restored to ready, while verifying task stayed verifying!
  await expect(group(page, 'next').locator('[data-team-task="t-paused"]')).toHaveAttribute('data-status', 'ready');
  await expect(group(page, 'running').locator('[data-team-task="t-verify"]')).toHaveAttribute('data-status', 'verifying');
});

test('command center 4 views (overview/board/graph/changes), live member inspector, member edit/remove, delivery summary, offline Twiglane diff & worktree cleanup across 1360/900/720', async ({ page }) => {
  const detail = team(
    [
      task('t-done', 'completed', {
        claimedByMemberId: 'm1',
        completedAt: 100,
        resultSummary: '已完成索引核心改动',
        verificationGate: { kind: 'command', command: 'npm', args: ['test'] },
      }),
      task('t-ready', 'ready', { assignedMemberId: 'm1' }),
      task('t-run', 'in_progress', { claimedByMemberId: 'm1', startedAt: 50 }),
      task('t-fail', 'failed', { assignedMemberId: 'm1', lastGateDiagnostic: 'AssertionError: expected 1 to equal 2\nstack...' }),
    ],
    ['s-lead', 's-back', null],
  );
  detail.members[1].sharedDirectory = false;
  detail.members[1].worktreePath = '/workspace/.wt/m1';
  detail.members[2].sharedDirectory = false;
  detail.members[2].worktreePath = '/workspace/.wt/m2';

  await installAcpMock(page, {
    conversations: [
      talk('solo', '单独的会话'),
      talk('s-lead', '规划会话'),
      snapshot({
        id: 's-back',
        directory: '/workspace/.wt/m1',
        state: 'ready',
        info: { title: '后端会话', updatedAt: null, usage: null },
        timeline: [agentMessage('m-back-1', '已完成检索索引核心实现并跑通测试。')],
      }),
    ],
  });
  await installDesktopFeatureStubs(page, {
    agentTeamsEnabled: true,
    teams: [detail],
    workspaceGitChanges: {
      '/workspace': { available: true, branch: 'main', truncated: false, files: [] },
      '/workspace/.wt/m1': {
        available: true,
        branch: 'team/m1',
        truncated: false,
        files: [
          { path: 'src/shared.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 14, deletions: 2 },
          { path: 'src/query.ts', oldPath: null, status: 'add', staged: false, unstaged: true, additions: 42, deletions: 0 },
        ],
      },
      '/workspace/.wt/m2': {
        available: true,
        branch: 'team/m2',
        truncated: false,
        files: [
          { path: 'src/shared.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 6, deletions: 1 },
        ],
      },
    },
    workspaceGitDiffs: {
      '/workspace/.wt/m1::src/shared.ts': {
        path: 'src/shared.ts',
        oldPath: null,
        change: 'modify',
        oldText: 'export const version = 1;\n',
        newText: 'export const version = 2;\n',
        isBinary: false,
        partial: false,
        truncated: false,
      },
    },
    worktreeCleanupInspections: {
      '/workspace/.wt/m1': {
        managed: true,
        worktreePath: '/workspace/.wt/m1',
        mainCheckout: '/workspace',
        branch: 'team/m1',
        missing: false,
        otherRunningSessions: [],
        dirtyFiles: ['M src/shared.ts'],
        unmergedCommits: ['abc1234 feat: search index'],
        cleanAndMerged: false,
        detail: null,
      },
      '/workspace/.wt/m2': {
        managed: true,
        worktreePath: '/workspace/.wt/m2',
        mainCheckout: '/workspace',
        branch: 'team/m2',
        missing: false,
        otherRunningSessions: [],
        dirtyFiles: [],
        unmergedCommits: [],
        cleanAndMerged: true,
        detail: null,
      },
    },
  });
  await page.setViewportSize({ width: 1360, height: 900 });
  await openWorkbench(page);
  await rail(page).locator('[data-rail-team]').click();

  // 1) Overview: live roster shows ACP reply snippet, failed task diagnostic preview, and change counts.
  await expect(roster(page).locator('[data-team-member-snippet="m1"]')).toContainText('已完成检索索引核心实现');
  await expect(page.locator('[data-team-attention-diagnostic]')).toContainText('AssertionError: expected 1 to equal 2');
  await expect(roster(page).locator('[data-team-member-changes="m1"]')).toContainText('+56');

  // 2) Right-hand Live Member Inspector: live timeline stream + direct message + fullscreen button.
  await roster(page).locator('[data-team-preview-member="m1"]').click();
  await expect(side(page).locator('[data-team-member-inspector="m1"]')).toContainText('已完成检索索引核心实现');
  await expect(side(page).locator('[data-team-inspector-fullscreen]')).toBeVisible();
  await page.keyboard.press('Escape');

  // 3) Changes view: aggregated multi-worktree files, cross-worktree conflict warning, embedded diff & offline Twiglane review.
  await switchTab(page, '变更');
  await expect(page.locator('[data-team-changes]')).toBeVisible();
  await expect(page.locator('[data-team-changes-conflicts]')).toContainText('src/shared.ts');
  await page.locator('[data-team-change-file="src/shared.ts"]').first().click();
  await expect(page.locator('[data-team-changes]')).toContainText('export const version = 2;');
  await page.locator('[data-team-changes-twiglane]').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __featureStubState: { twiglaneDirectoryReviews: Array<{ directory: string }> } }).__featureStubState.twiglaneDirectoryReviews.length)).toBe(1);

  // 4) Runtime Member Edit & Remove (edit m2 name, then remove idle non-lead m2).
  await switchTab(page, '总览');
  await roster(page).locator('[data-team-edit-member="m2"]').click();
  await expect(side(page).locator('[data-team-member-editor="m2"]')).toBeVisible();
  await side(page).locator('[data-team-member-editor-name]').fill('复核专家');
  await side(page).locator('[data-team-member-save]').click();
  await expect(roster(page).locator('[data-team-member-card="m2"]')).toContainText('复核专家');
  await page.keyboard.press('Escape');
  await roster(page).locator('[data-team-edit-member="m2"]').click();
  await side(page).locator('[data-team-remove-member="m2"]').click();
  await page.locator('.confirmation-dialog').getByRole('button', { name: '移除成员' }).click();
  await expect(roster(page).locator('[data-team-member-card="m2"]')).toHaveCount(0);

  // 5) Board view: 4 columns + collapse toggle + legal menu move.
  await switchTab(page, '看板');
  await expect(page.locator('[data-team-kanban]')).toBeVisible();
  for (const col of ['todo', 'in_progress', 'review', 'done']) {
    await expect(page.locator(`[data-team-kanban-col="${col}"]`)).toBeVisible();
  }
  await page.locator('[data-team-kanban-collapse="done"]').click();
  await expect(page.locator('[data-team-kanban-col="done"]')).toHaveAttribute('data-collapsed', 'true');
  await page.locator('[data-team-kanban-collapse="done"]').click();

  // 6) Worktree cleanup drawer: opens from More menu, shows dirty force confirm, cleans clean worktree.
  await teamPage(page).getByRole('button', { name: '团队操作' }).click();
  await page.getByRole('menu', { name: '团队操作' }).locator('[data-team-open-cleanup]').click();
  await expect(side(page).locator('[data-team-cleanup-panel]')).toBeVisible();
  await expect(side(page).locator('[data-team-cleanup-run]')).toBeDisabled();
  await side(page).locator('[data-team-confirm-dirty]').first().check();
  await expect(side(page).locator('[data-team-cleanup-run]')).toBeEnabled();
  await side(page).locator('[data-team-cleanup-run]').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __featureStubState: { cleanedWorktrees: unknown[] } }).__featureStubState.cleanedWorktrees.length)).toBe(1);
  await page.keyboard.press('Escape');

  // 7) Multi-width (1360 / 900 / 720) zero horizontal overflow across views.
  for (const width of [1360, 900, 720]) {
    await page.setViewportSize({ width, height: 820 });
    for (const tab of ['总览', '看板', '变更'] as const) {
      await switchTab(page, tab);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `overflow at ${width}px ${tab}`).toBeLessThanOrEqual(1);
    }
  }

  // 8) Delivery summary & formal acceptance complete -> read-only state still keeps offline Changes readable.
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.evaluate(() => {
    const win = window as unknown as StubWindow;
    const d = win.__featureStubState.teams.get('T')!;
    for (const item of d.tasks) {
      item.status = 'completed';
      item.completedAt = 200;
    }
    win.__emitFeatureEvent('cliora:team-updated', { teamId: 'T' });
  });
  await switchTab(page, '总览');
  await expect(page.locator('[data-team-delivery-summary]')).toBeVisible();
  await teamPage(page).locator('[data-team-complete]').click();
  await page.locator('.confirmation-dialog').getByRole('button', { name: '验收完成' }).click();
  await expect(teamPage(page).locator('[data-team-status="completed"]')).toBeVisible();
  await expect(commandBar(page)).toHaveCount(0);
  await switchTab(page, '变更');
  await expect(page.locator('[data-team-change-file="src/shared.ts"]')).toBeVisible();
});
