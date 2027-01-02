import type { Page } from '@playwright/test';
import { homeData, installHomeFixtures } from '../../scripts/capture-home-fixtures.mjs';
import { agentMessage, clickWorkbenchMenuItem, installAcpMock, openPaneMenuItem, openWorkbench, snapshot } from './acpMock';
import { installDesktopFeatureStubs, openOptional } from './fixtures';
import { openHome } from './loadApp';
import { expect, test } from './sharedPage';
import type { CreateTeamInput, TeamDetail } from '../../src/types/team';

type Call = { command: string; args: Record<string, unknown> };
type LaunchWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
  __featureStubState: { teams: Map<string, TeamDetail>; teamCalls: string[]; teamLaunchRequests: Array<{ memberId: string; request: { directory: string | null; worktreeIntent: string } }> };
  __team: { calls: Call[]; held: Array<{ command: string; answer: (failure?: string) => void }>; hold: string[] };
};
type Cli = [id: string, name: string, chat?: boolean];

const talk = (id: string, title: string) => snapshot({ id, info: { title, updatedAt: null, usage: null }, timeline: [agentMessage('m-' + id, 'Hello from ' + id)] });
const form = (page: Page) => page.locator('[data-stage-page="team-new"]');
const goal = (page: Page) => form(page).locator('[data-team-goal-input]');
const submit = (page: Page) => form(page).locator('[data-team-create-submit]');
const plan = (page: Page) => form(page).locator('[data-team-plan]');
const member = (page: Page, index: number) => form(page).locator(`[data-team-member-draft="${index}"]`);
const teamPage = (page: Page) => page.locator('[data-stage-page="team"]');
const confirm = (page: Page) => page.locator('.confirmation-dialog');

/** Other CLIs, a directory without Git, and team commands a test can hold or refuse. */
async function prepare(page: Page, { clis, git = true }: { clis?: Cli[]; git?: boolean } = {}) {
  await page.addInitScript(({ clis, git }) => {
    const win = window as unknown as LaunchWindow;
    const invoke = win.__TAURI_INTERNALS__.invoke;
    win.__team = { calls: [], held: [], hold: [] };
    win.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      if (command === 'worktree_base_preview') return { available: git, kind: 'default', reference: git ? 'main' : null, candidates: [] };
      if (command === 'scan_installed_tools_fast') return (clis ?? []).map(([toolId, name]) => ({ toolId, name, installed: !((window as any).__absent ?? []).includes(toolId) }));
      if (command.startsWith('team_')) win.__team.calls.push({ command, args: structuredClone(args) });
      if (win.__team.hold.includes(command)) {
        const failure = await new Promise<string | undefined>((answer) => { win.__team.held.push({ command, answer }); });
        if (failure) throw { code: 'native_error', message: failure, action: '' };
      }
      const value = await invoke(command, args);
      if (command !== 'list_cli_adapters' || !clis) return value;
      const catalog = value as { registered: Array<Record<string, unknown>> };
      const registered = clis.map(([id, name, chat = true]) => ({ ...catalog.registered[0], id, name, acp: chat ? catalog.registered[0].acp : { state: 'unsupported' } }));
      return { ...catalog, registered, managedIds: registered.map((item) => item.id) };
    };
  }, { clis, git });
}
const hold = (page: Page, ...commands: string[]) => page.evaluate((value) => { (window as unknown as LaunchWindow).__team.hold = value; }, commands);
const answer = (page: Page, failure?: string) => page.evaluate((value) => { (window as unknown as LaunchWindow).__team.held.shift()!.answer(value); }, failure);
const calls = (page: Page, command: string) => page.evaluate((value) => (window as unknown as LaunchWindow).__team.calls.filter((item) => item.command === value).map((item) => item.args), command);
const created = async (page: Page) => (await calls(page, 'team_create')).map((args) => args.input as CreateTeamInput);

async function open(page: Page, options: Parameters<typeof prepare>[1] = {}, conversations = [talk('a1', '甲')]) {
  await installAcpMock(page, { conversations });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true });
  await prepare(page, options);
  await page.setViewportSize({ width: 1360, height: 900 });
  await openWorkbench(page);
  if (conversations.length) await openPaneMenuItem(page, '新建团队');
}

test('a goal is all it takes: the suggestion says what starts, and the team opens while its members start', async ({ page }) => {
  await open(page, { clis: [['one', 'Alpha'], ['two', 'Beta'], ['three', 'Gamma'], ['four', 'Plain', false]] });
  await expect(goal(page)).toBeFocused();
  await expect(form(page).locator('[data-team-workspace-input]')).not.toHaveAttribute('data-value', '');
  await expect(submit(page)).toBeDisabled();
  await expect(form(page).locator('[data-team-create-blocked]')).toHaveText('填写团队目标，或添加预设任务。');
  // Each member starts as a single borderless summary row (no 12-box bordered grid).
  await expect(form(page).locator('[data-team-member-draft]')).toHaveCount(3);
  await expect(form(page).locator('[data-team-member-draft] input')).toHaveCount(0);
  const line = member(page, 1);
  await expect(line).toContainText('实现');
  await expect(line).toContainText('Beta');
  await expect(line).toContainText('独立工作树');
  await expect(line.locator('[data-team-member-role-prompt]')).toHaveCount(0);
  // Clicking a member row expands its unified single-role control & settings in place.
  await member(page, 0).locator('[data-team-member-more]').click();
  await expect(member(page, 0).locator('[data-team-member-role="0"]')).toContainText('规划');
  await expect(member(page, 0).locator('[data-team-member-role-prompt="0"]')).toBeVisible();
  await member(page, 0).locator('[data-team-member-more]').click();
  // One-line launch summary replaces the 5-line grey disclaimer box.
  await expect(plan(page).locator('[data-team-plan-sessions="3"]')).toContainText('将启动 3 个会话 · 1 独立工作树');
  await expect(plan(page)).not.toContainText('按职责不修改文件');
  await expect(plan(page)).toBeInViewport({ ratio: 1 });

  await hold(page, 'team_launch_member');
  await goal(page).fill('检索支持中文短词，导出时界面不卡顿。另外补上测试');
  await goal(page).press('ControlOrMeta+Enter');
  await expect(teamPage(page)).toBeVisible();
  await expect(teamPage(page).locator('h2')).toHaveText('检索支持中文短词，导出时界面不卡顿');
  // Three start at a time and every one of them is shown as starting in the Overview live roster.
  await expect(page.locator('[data-rail-member]')).toHaveCount(3);
  await expect(teamPage(page).locator('[data-team-member-status="starting"]')).toHaveText(['启动中', '启动中', '启动中']);
  for (const button of await teamPage(page).locator('[data-team-launch-member]').all()) await expect(button).toBeDisabled();
  await hold(page);
  for (let i = 0; i < 3; i++) await answer(page);
  await expect(teamPage(page).locator('[data-team-stop-member]')).toHaveCount(3);
  const [input] = await created(page);
  expect(input.members!.map(({ role, toolId, launchMode, permissionProfile, sharedDirectory }) => [role, toolId, launchMode, permissionProfile, sharedDirectory])).toEqual([
    ['规划', 'one', 'acp', 'workspace_safe', true], ['实现', 'two', 'acp', 'workspace_safe', false], ['复核', 'three', 'acp', 'workspace_safe', true],
  ]);
  expect(input.tasks).toEqual([]);
  expect(await calls(page, 'team_launch_member')).toHaveLength(3);
});

test('from the home page the task, its folder and the CLI come along, and an unfinished draft is not replaced', async ({ page }) => {
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { data: homeData() });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true });
  await prepare(page);
  await page.goto('/');
  await openHome(page);
  const composer = page.locator('[data-home-composer]');
  const task = composer.getByRole('textbox', { name: '要做的事' });
  await task.fill('订单导出支持断点续传');
  await composer.locator('[data-home-team]').click();
  await expect(goal(page)).toHaveValue('订单导出支持断点续传');
  const directory = form(page).locator('[data-team-workspace-input]');
  await expect(directory).toHaveAttribute('data-value', /^custom:\/Users\/demouser\/work\//);
  const rawVal = (await directory.getAttribute('data-value')) ?? '';
  const first = rawVal.replace(/^custom:/, '');
  await expect(submit(page)).toBeEnabled();

  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(task).toHaveValue('');
  await task.fill('另一个目标');
  await composer.locator('[data-home-team]').click();
  await expect(goal(page)).toHaveValue('订单导出支持断点续传');
  await form(page).locator('[data-team-offer-take]').click();
  await expect(goal(page)).toHaveValue('另一个目标');
  // The goal that made room is offered in turn, and after the start it is the draft.
  await expect(form(page).locator('[data-team-offer]')).toContainText('订单导出支持断点续传');
  await submit(page).click();
  await expect(teamPage(page)).toBeVisible();
  const [input] = await created(page);
  expect([input.name, input.goal, input.workspaceDir]).toEqual(['另一个目标', '另一个目标', first]);
  await expect(page.locator('[data-workbench-notice]')).toContainText('另一个目标还没有启动');
  await openHome(page);
  await composer.locator('[data-home-team]').click();
  await expect(goal(page)).toHaveValue('订单导出支持断点续传');
});

test('starting the older draft keeps the goal that came from the home page', async ({ page }) => {
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { data: homeData() });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true });
  await prepare(page);
  await page.goto('/');
  await openHome(page);
  const composer = page.locator('[data-home-composer]');
  await composer.locator('textarea').fill('先做的目标');
  await composer.locator('[data-home-team]').click();
  await expect(goal(page)).toHaveValue('先做的目标');
  await openHome(page);
  await composer.locator('textarea').fill('后来的目标');
  await composer.locator('[data-home-team]').click();
  await expect(form(page).locator('[data-team-offer]')).toContainText('后来的目标');
  await submit(page).click();
  await expect(teamPage(page)).toBeVisible();
  expect((await created(page)).map((input) => input.goal)).toEqual(['先做的目标']);
  await openHome(page);
  await composer.locator('[data-home-team]').click();
  await expect(goal(page)).toHaveValue('后来的目标');
  await expect(form(page).locator('[data-team-offer]')).toHaveCount(0);
});

test('a CLI that is not installed gets no member by itself, and says so when it is chosen', async ({ page }) => {
  await page.addInitScript(() => { (window as any).__absent = ['one']; });
  await open(page, { clis: [['one', 'Alpha'], ['two', 'Beta'], ['three', 'Gamma']] });
  await expect(member(page, 0)).toContainText('Beta');
  await expect(member(page, 1)).toContainText('Gamma');
  await expect(member(page, 2)).toContainText('Beta');
  await member(page, 0).locator('[data-team-member-more]').click();
  await member(page, 0).getByRole('button', { name: 'CLI', exact: true }).click();
  await page.getByRole('option', { name: /Alpha/ }).click();
  await expect(form(page).locator('[data-team-member-missing="0"]')).toContainText('没有找到 Alpha');
  // A late answer changes the suggestion only after another look.
  await form(page).locator('[data-team-draft-clear]').click();
  await confirm(page).getByRole('button', { name: /清空|放弃|清除/ }).click();
  await expect(member(page, 0)).toContainText('Beta');
});

test('switched off, neither the home page nor the launcher offers a team or reads one', async ({ page }) => {
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { data: homeData() });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: false });
  await prepare(page);
  await page.goto('/');
  await openHome(page);
  await expect(page.locator('[data-home-composer]')).toBeVisible();
  await expect(page.locator('[data-home-team]')).toHaveCount(0);
  await page.locator('[data-home-composer]').getByRole('button', { name: '更多设置' }).click();
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
  await expect(page.locator('[data-launcher-team]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as LaunchWindow).__team.calls)).toEqual([]);
});

test('an empty workbench offers a team with the words already typed', async ({ page }) => {
  await open(page, {}, []);
  const launcher = page.locator('[data-workbench-launcher]');
  await launcher.locator('textarea').first().fill('重构登录流程');
  await launcher.locator('[data-launcher-team]').click();
  await expect(goal(page)).toHaveValue('重构登录流程');
  await form(page).locator('[data-stage-back]').click();
  await expect(launcher).toBeVisible();
});

test('one CLI fills every combination, and a folder without Git is shared', async ({ page }) => {
  await open(page, { git: false });
  await expect(plan(page)).toContainText('将启动 3 个会话 · 共享目录');
  await expect(plan(page)).toContainText('只有 Codex 可用，所有成员都使用它。');
  await expect(plan(page).locator('[data-team-plan-no-worktree]')).toHaveText('这个目录不能新建工作树，成员会在同一目录中工作。');
  for (const [combo, names] of [['2 人轻协作', ['实现', '复核']], ['并行调研', ['规划', '调研 1', '调研 2']], ['前后端分工', ['规划', '前端', '后端']], ['实现并复核', ['规划', '实现', '复核']]] as const) {
    await form(page).getByRole('radio', { name: combo }).click();
    for (const [index, name] of names.entries()) await expect(member(page, index)).toContainText(name);
  }
  await goal(page).fill('修正首页的错别字');
  await expect(form(page).locator('[data-team-small-goal]')).toContainText('单个会话通常更省用量');
  // Asking for a worktree there is said to fail before it does.
  await member(page, 1).locator('[data-team-member-more]').click();
  await member(page, 1).getByRole('radio', { name: '独立工作树' }).click();
  await expect(plan(page).getByRole('alert')).toContainText('实现将无法启动');
  await member(page, 1).getByRole('radio', { name: '共享目录' }).click();
  await submit(page).click();
  await expect(teamPage(page).locator('h2')).toHaveText('修正首页的错别字');
  await expect.poll(() => page.evaluate(() => (window as unknown as LaunchWindow).__featureStubState.teamLaunchRequests.map(({ request }) => request.worktreeIntent))).toEqual(['given', 'given', 'given']);
});

test('changed members are only replaced after a question, and tasks let go of a member that is gone', async ({ page }) => {
  await open(page, { clis: [['one', 'Alpha'], ['two', 'Beta', false]] });
  await expect(plan(page)).toContainText('只有 Alpha 能自动接收任务');
  await member(page, 2).locator('[data-team-member-more]').click();
  await member(page, 2).getByRole('button', { name: 'CLI' }).click();
  await page.getByRole('option', { name: 'Beta' }).click();
  await expect(member(page, 2).locator('[data-team-member-model="2"]')).toBeDisabled();
  await expect(member(page, 2).locator('[data-team-model-unsupported]')).toBeVisible();
  await expect(member(page, 2).getByRole('button', { name: '权限档位' })).toContainText('手动审批');
  await expect(plan(page)).toContainText('团队不会自动向终端输入命令');
  await member(page, 2).getByRole('button', { name: 'CLI' }).click();
  await page.getByRole('option', { name: 'Alpha' }).click();
  // Back at the other CLI it still asks for everything.
  await expect(member(page, 2).getByRole('button', { name: '权限档位' })).toContainText('手动审批');

  await openOptional(form(page));
  await form(page).locator('[data-team-add-task]').click();
  const task = form(page).locator('[data-team-task-draft="0"]');
  await task.getByRole('textbox', { name: '任务标题' }).fill('检查');
  await task.getByRole('button', { name: '指派成员' }).click();
  await page.getByRole('option', { name: '复核' }).click();
  await form(page).getByRole('radio', { name: '并行调研' }).click();
  await confirm(page).getByRole('button', { name: '取消' }).click();
  await expect(member(page, 1)).toContainText('实现');
  await member(page, 2).locator('[data-team-remove-member]').click();
  await expect(form(page).locator('[data-team-member-draft]')).toHaveCount(2);
  await expect(task.getByRole('button', { name: '指派成员' })).toContainText('未指派');
  await form(page).locator('[data-team-combo-reset]').click();
  await confirm(page).getByRole('button', { name: '替换' }).click();
  await expect(form(page).locator('[data-team-member-draft]')).toHaveCount(3);
});

test('a cycle names its tasks and keeps the team from starting', async ({ page }) => {
  await open(page);
  await goal(page).fill('G');
  await openOptional(form(page));
  for (const [index, title] of ['设计', '实现', '说明'].entries()) {
    await form(page).locator('[data-team-add-task]').click();
    await form(page).locator(`[data-team-task-draft="${index}"]`).getByRole('textbox', { name: '任务标题' }).fill(title);
  }
  await form(page).locator('[data-team-task-draft="0"]').getByRole('button', { name: 't2 · 实现' }).click();
  await form(page).locator('[data-team-task-draft="1"]').getByRole('button', { name: 't1 · 设计' }).click();
  await expect(form(page).locator('[data-team-cycle-error]')).toHaveText('检测到循环依赖：t1 · 设计 → t2 · 实现 → t1 · 设计');
  await expect(form(page).locator('[data-in-cycle]')).toHaveCount(2);
  await expect(form(page).locator('[data-team-create-blocked]')).toContainText('循环依赖');
  await expect(submit(page)).toBeDisabled();
});

test('a creation under way outlasts the page and happens once; refused, everything typed is still there', async ({ page }) => {
  await open(page);
  await goal(page).fill('只建一次');
  await hold(page, 'team_create');
  const away = async () => {
    await page.locator('[data-session-id="a1"]').first().click();
    await expect(form(page)).toBeHidden();
  };
  const back = async () => {
    await openPaneMenuItem(page, '新建团队');
    await expect(form(page)).toBeVisible();
  };
  await submit(page).dblclick();
  await away();
  await back();
  await expect(goal(page)).toHaveValue('只建一次');
  await expect(submit(page)).toBeDisabled();
  await expect(form(page).locator('[data-team-create-blocked]')).toHaveText('正在创建团队…');
  await away();
  await answer(page, '磁盘已满');
  await back();
  await expect(form(page).locator('[data-team-create-error]')).toHaveText('磁盘已满。');
  await expect(goal(page)).toHaveValue('只建一次');
  await submit(page).click();
  await expect(submit(page)).toBeDisabled();
  await away();
  await answer(page);
  // It was created behind the session, which stays in front.
  await expect(page.locator('[data-rail-team]')).toContainText('只建一次');
  await expect(page.locator('[data-pane-session="a1"]')).toBeVisible();
  expect(await created(page)).toHaveLength(2);
  expect(await page.evaluate(() => (window as unknown as LaunchWindow).__featureStubState.teams.size)).toBe(1);
  await openPaneMenuItem(page, '团队工作区');
  await expect(teamPage(page)).toBeVisible();
});

test('the draft survives the switch being turned off and on', async ({ page }) => {
  await open(page);
  await goal(page).fill('保留我');
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog').filter({ has: page.getByRole('combobox') });
  await palette.getByRole('combobox').fill('Agent 团队');
  await palette.getByRole('option', { name: 'Agent 团队' }).first().click();
  const settings = page.getByRole('dialog', { name: '设置' });
  const toggle = settings.getByRole('switch', { name: 'Agent 团队' });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(form(page)).toHaveCount(0);
  await openPaneMenuItem(page, '新建团队');
  await expect(goal(page)).toHaveValue('保留我');
});

test('members that did not start are explained one by one in the team', async ({ page }) => {
  await open(page);
  await goal(page).fill('部分失败');
  await hold(page, 'team_launch_member');
  await submit(page).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as LaunchWindow).__team.held.length)).toBe(3);
  await hold(page);
  await answer(page, '工作树已被占用');
  await answer(page, '未登录');
  await answer(page);
  const failed = teamPage(page).locator('[data-team-failed-start]');
  await expect(failed).toHaveCount(2);
  await expect(failed.filter({ hasText: '工作树已被占用' })).toHaveCount(1);
  await expect(failed.filter({ hasText: '未登录' })).toHaveCount(1);
  await failed.first().getByRole('button', { name: '重试' }).click();
  await expect(failed).toHaveCount(1);
  expect(await created(page)).toHaveLength(1);
});

test('in English the roles are written in English, and nothing leaves the page at 720px', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cliora:language', 'en'));
  await installAcpMock(page, { conversations: [talk('a1', 'One')], theme: 'dark' });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true });
  await prepare(page, { clis: [['one', 'A command line tool with a long name'], ['two', 'Beta']] });
  await page.setViewportSize({ width: 720, height: 760 });
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Pages' }).getByRole('button', { name: 'Workbench', exact: true }).click();
  await page.locator('[data-tool="more"]').click();
  await clickWorkbenchMenuItem(page, 'New team');
  await member(page, 0).locator('[data-team-member-more]').click();
  await expect(member(page, 0).locator('[data-team-member-role-prompt]')).toHaveValue(/^Split the goal into clear tasks/);
  await openOptional(form(page));
  await form(page).locator('[data-team-add-task]').click();
  const wide = await form(page).evaluate((root) => [...root.querySelectorAll<HTMLElement>('*')].filter((node) => node.getBoundingClientRect().right > innerWidth + 1).map((node) => node.outerHTML.slice(0, 80)));
  expect(wide).toEqual([]);
});

test('real adapters with unverified ACP state enable chat mode by default and submit launchMode acp', async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('a1', '甲')] });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true });
  await prepare(page, { clis: [['pi', 'Pi'], ['codex', 'Codex'], ['legacy', 'Legacy', false]] });
  // Override ACP capability on chat-capable adapters to 'unverified' to match real Rust adapters.
  await page.addInitScript(() => {
    const win = window as unknown as LaunchWindow;
    const prevInvoke = win.__TAURI_INTERNALS__.invoke;
    win.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      const value = await prevInvoke(command, args);
      if (command !== 'list_cli_adapters') return value;
      const catalog = value as { registered: Array<Record<string, unknown>> };
      const registered = catalog.registered.map((item) => (
        item.id === 'legacy'
          ? { ...item, acp: { state: 'unsupported', evidence: 'documented', reason: '' } }
          : { ...item, acp: { state: 'unverified', evidence: 'documented', reason: '' } }
      ));
      return { ...catalog, registered };
    };
  });
  await page.setViewportSize({ width: 1360, height: 900 });
  await openWorkbench(page);
  await openPaneMenuItem(page, '新建团队');

  // Chat-capable unverified adapters are picked over terminal-only adapters and default to 对话 mode.
  await member(page, 0).locator('[data-team-member-more]').click();
  const chatOption = member(page, 0).getByRole('radio', { name: '对话' });
  await expect(chatOption).toBeEnabled();
  await expect(chatOption).toBeChecked();
  await expect(plan(page)).not.toContainText('团队不会自动向终端输入命令');

  await goal(page).fill('修复 ACP 对话模式自动派发');
  await submit(page).click();
  await expect(teamPage(page)).toBeVisible();
  const [input] = await created(page);
  expect(input.members!.every((item) => item.launchMode === 'acp')).toBe(true);
});

test('launch dialog supports manual workspace path, base ref & worktree prepare preview, @ file mention, pair preset, orchestration mode, and expand-from-session seeding', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'sess-expand',
        directory: '/repo/core',
        info: { title: '登录鉴权改造', updatedAt: null, usage: null },
        timeline: [agentMessage('m-ex', '已经完成 OAuth 回调解析，下一步需要拆分测试与前端适配。')],
      }),
    ],
    promptFixtures: [
      { id: 'p-team', version: 1, title: '团队验收清单', body: '交付前确保零水平溢出并补充回归测试。', tags: ['team'], favorite: true },
    ],
  });
  await installDesktopFeatureStubs(page, {
    agentTeamsEnabled: true,
    workspaceFiles: ['src/auth/login.ts', 'src/auth/token.ts'],
    worktreePrepareCommands: { '/repo/custom-app': 'npm ci' },
  });
  await page.addInitScript(() => {
    const win = window as unknown as LaunchWindow;
    const invoke = win.__TAURI_INTERNALS__.invoke;
    win.__team = { calls: [], held: [], hold: [] };
    win.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      if (command === 'worktree_base_preview') {
        return { available: true, kind: 'default', reference: 'main', configuredDefault: 'main', candidates: ['main', 'release/v2'] };
      }
      if (command.startsWith('team_')) win.__team.calls.push({ command, args: structuredClone(args) });
      return invoke(command, args);
    };
  });
  await page.setViewportSize({ width: 1360, height: 900 });
  await openWorkbench(page);

  // 1) Expand active session into a team -> pre-fills goal with session excerpt.
  await openPaneMenuItem(page, '扩展为团队');
  await expect(form(page)).toBeVisible();
  await expect(goal(page)).toContainText('OAuth 回调解析');

  // 2) Manual directory entry via searchable/creatable workspace FilterSelect.
  await form(page).locator('[data-team-workspace-input]').click();
  await page.locator('[data-select-panel="true"] input').fill('/repo/custom-app');
  await page.locator('[data-select-panel="true"] [role="option"][data-create="true"]').click();

  // 3) Git base ref selection and worktree prepare command preview.
  await expect(plan(page).locator('[data-team-plan-prepare]')).toContainText('npm ci');
  await form(page).locator('[data-team-base-ref]').click();
  await page.locator('[data-select-panel="true"] [role="option"]', { hasText: 'release/v2' }).click();
  await expect(plan(page)).toContainText('release/v2');

  // 4) @ file mention button in goal toolbar inserts workspace file reference.
  await form(page).locator('[data-team-goal-mention]').click();
  await page.locator('[role="option"]', { hasText: 'src/auth/login.ts' }).first().click();
  await expect(goal(page)).toContainText('src/auth/login.ts');

  // 5) Pair preset (2 members) + semi-auto orchestration mode + custom model selection.
  await form(page).getByRole('radio', { name: '2 人轻协作' }).click();
  await expect(form(page).locator('[data-team-member-draft]')).toHaveCount(2);
  await member(page, 0).locator('[data-team-member-more]').click();
  await member(page, 0).locator('[data-team-member-model="0"]').click();
  await page.locator('[data-select-panel="true"] input').fill('gpt-5.4');
  await page.locator('[data-select-panel="true"] [role="option"]').first().click();
  await form(page).getByRole('radio', { name: '半自动' }).click();

  await submit(page).click();
  await expect(teamPage(page)).toBeVisible();
  const [input] = await created(page);
  expect(input.workspaceDir).toBe('/repo/custom-app');
  expect(input.baseRef).toBe('release/v2');
  expect(input.config?.orchestrationMode).toBe('semi_auto');
  expect(input.members).toHaveLength(2);
  expect(input.members![0].model).toBe('gpt-5.4');
});
