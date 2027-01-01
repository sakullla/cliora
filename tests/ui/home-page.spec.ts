import type { Page } from '@playwright/test';
import { homeData, installHomeFixtures } from '../../scripts/capture-home-fixtures.mjs';
import { installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { openHome } from './loadApp';
import { expect, test } from './sharedPage';

type Options = { yolo?: boolean; remote?: boolean; live?: boolean; data?: unknown };

/** One business project of 103 repositories, five CLIs, as the page is really used. */
async function open(page: Page, { live = false, data = homeData(), ...options }: Options = {}) {
  const sessions = live ? [
    { id: 'live-0', toolId: 'claude_code', projectId: null, directory: '/Users/demouser/work/aurora/aurora-api-orders', mode: 'normal', running: true, exitCode: null, startedAt: 1 },
    { id: 'live-1', toolId: 'codex', projectId: null, directory: '/Users/demouser/work/aurora/harbor-gateway', mode: 'normal', running: true, exitCode: null, startedAt: 2 },
  ] : [];
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { ...options, data: { ...(data as object), live: sessions } });
  await page.goto('/');
  if (live) await expect(page.locator('[data-session-id="live-1"]').first()).toBeVisible();
  await openHome(page);
}
const composer = (page: Page) => page.locator('[data-home-composer]');
const launches = (page: Page) => page.evaluate(() => (window as any).__homeCalls.filter((call: any) => /^(launch_|start_|create_|acp_(?:start_|resume_|fork_|prompt$))/.test(call.command)));
const rows = (page: Page) => page.locator('[data-repository-id]');

test('the first screen of a 1280x780 window has the task field and the repositories used last, one line each', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 780 });
  await open(page, { live: true });
  await expect(rows(page).first()).toBeVisible();
  await expect(page.locator('[data-tool-row] [data-status="managedTool.ok"]').first()).toBeVisible();
  await expect(composer(page)).toBeInViewport({ ratio: 1 });
  const shown = await rows(page).evaluateAll((nodes) => {
    const bottom = document.querySelector('main.content')!.getBoundingClientRect().bottom;
    return nodes.map((node) => node.getBoundingClientRect()).filter((box) => box.bottom <= bottom).map((box) => Math.round(box.height));
  });
  expect(shown.length).toBeGreaterThanOrEqual(6);
  expect([...new Set(shown)]).toEqual([44]);
  // One primary action on the page, and no duplicate "+ New session" button in the greeting header.
  await expect(page.locator('main.content [data-variant="primary"]').filter({ visible: true })).toHaveCount(1);
  await expect(page.locator('.home-head').getByRole('button', { name: /新建会话/ })).toHaveCount(0);
});

test('home removes floating YOLO headings and empty workspace promo bars while keeping workspace actions in the menu', async ({ page }) => {
  await open(page, { yolo: true, data: homeData({ business: false, directories: 2 }) });
  await expect(page.locator('[data-launch-default="yolo"]')).toHaveCount(0);
  await expect(page.locator('[data-empty-workspace]')).toHaveCount(0);
  await page.getByRole('button', { name: '项目操作', exact: true }).click();
  const menu = page.getByRole('menu', { name: '项目操作' });
  await expect(menu.getByRole('menuitem', { name: '新建项目', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '打开项目清单', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
});

test('nothing on the page overlaps or leaves it, from narrow to wide and at every density', async ({ page }) => {
  await open(page, { live: true, yolo: true });
  await expect(rows(page).first()).toBeVisible();
  for (const width of [720, 900, 1160, 1440, 1920, 2560]) for (const density of ['compact', 'standard', 'relaxed']) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((value) => new Promise((resolve) => { document.documentElement.dataset.density = value; requestAnimationFrame(() => requestAnimationFrame(resolve)); }), density);
    const wrong = await page.locator('main.content').evaluate((main) => {
      const found: string[] = [];
      if (main.scrollWidth > main.clientWidth) found.push('the page scrolls sideways');
      const groups = ['.home > *', '[data-home-composer] button', '.section-heading > *', '[data-home-section="recent"] li', '[data-tool-row]', '[data-business-workspaces] button[aria-pressed]:not([data-repository-id] *)', '[data-repository-id]'];
      for (const group of groups) {
        const nodes = [...main.querySelectorAll(group)].filter((node) => node.getClientRects().length).slice(0, 40);
        const boxes = nodes.map((node) => node.getBoundingClientRect());
        boxes.forEach((a, index) => boxes.slice(index + 1).forEach((b) => {
          if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) found.push(`${group}: ${nodes[index].textContent?.slice(0, 20)}`);
        }));
      }
      return found;
    });
    expect(wrong, `${width} ${density}`).toEqual([]);
  }
});

test('a task typed on the home page starts in the chosen repository with the chosen CLI', async ({ page }) => {
  await open(page);
  const box = composer(page);
  const task = box.getByRole('textbox', { name: '要做的事' });
  await box.getByRole('button', { name: '在哪里做' }).click();
  await page.keyboard.type('harbor-gateway');
  await page.getByRole('listbox', { name: '在哪里做' }).getByRole('option', { name: /harbor-gateway/ }).click();
  await box.getByRole('button', { name: '用哪个 CLI' }).click();
  await page.getByRole('listbox', { name: '用哪个 CLI' }).getByRole('option', { name: 'Codex' }).click();
  // An empty field and a line break start nothing.
  await task.focus();
  await page.keyboard.press('Enter');
  await task.fill('检查限流');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('并补测试');
  expect(await launches(page)).toEqual([]);
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await launches(page)).length).toBeGreaterThan(0);
  const [launch] = await launches(page);
  const sent = JSON.stringify(launch);
  expect(sent).toContain('harbor-gateway');
  expect(sent).toContain('codex');
  expect(sent).toContain('检查限流\\n并补测试');
  expect((await launches(page)).length).toBe(1);
});

test('running sessions lead the recent row and open in the workbench', async ({ page }) => {
  await open(page, { live: true });
  const recent = page.locator('[data-home-section="recent"]');
  await expect(recent.getByRole('heading')).toContainText('正在进行');
  await expect(recent.locator('[data-live-session]')).toHaveCount(2);
  await expect(recent.getByRole('listitem').first()).toHaveAttribute('data-live-session', /live-/);
  await recent.locator('[data-live-session="live-0"]').getByRole('button').click();
  await expect(page.locator('[role="tab"][data-session-id="live-0"]')).toHaveAttribute('aria-selected', 'true');
});

test('the recent list keeps the chosen session in view across pages, resizes and a keyboard switch', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const data = homeData();
  // None of these saved sessions is the record of the live session in aurora-api-orders.
  data.recent[0].cwd = '/Users/demouser/work/aurora/another-folder';
  await open(page, { live: true, data });
  const recent = page.locator('[data-home-section="recent"]');
  const live = recent.getByRole('button', { name: /正在进行/ });
  const saved = recent.getByRole('button', { name: '最近会话' });
  await expect(live).toHaveAttribute('aria-pressed', 'true');
  await live.press('ArrowRight');
  await expect(saved).toBeFocused();
  await expect(saved).toHaveAttribute('aria-pressed', 'true');
  await expect(recent.locator('[data-saved-session]')).toHaveCount(2);
  const next = recent.getByRole('button', { name: '下一组会话' });
  const prev = recent.getByRole('button', { name: '上一组会话' });
  await expect(prev).toHaveAttribute('aria-disabled', 'true');
  await next.click();
  await expect(recent.locator('[data-saved-session="record-2"]')).toBeVisible();
  await next.click();
  await expect(next).toHaveAttribute('aria-disabled', 'true');
  await expect(recent.locator('[data-saved-session="record-4"]')).toBeVisible();
  await page.setViewportSize({ width: 1100, height: 850 });
  await expect(recent.locator('[data-saved-session]')).toHaveCount(3);
  await expect(recent.locator('[data-saved-session="record-4"]')).toBeVisible();
  await prev.click();
  await expect(recent.locator('[data-saved-session="record-0"]')).toBeVisible();
  await saved.press('ArrowLeft');
  await expect(live).toBeFocused();
  await expect(recent.locator('[data-live-session]')).toHaveCount(2);
  expect(await launches(page)).toEqual([]);
});

test('English home controls stay inside the split header in relaxed density', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.addInitScript(() => {
    localStorage.setItem('cliora:language', 'en');
    localStorage.setItem('cliora:interface-density', 'relaxed');
  });
  await open(page, { live: true });
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  const recent = page.locator('[data-home-section="recent"]');
  await expect(recent.getByRole('button', { name: 'Recent' })).toBeVisible();
  expect(await recent.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
});

test('a request for approval is visible on the first page ahead of idle work', async ({ page }) => {
  const permission = {
    requestId: 'confirm-1', subject: 'run tests', description: '', outcome: null,
    options: [{ optionId: 'yes', name: '允许', kind: 'allow_once' }, { optionId: 'no', name: '拒绝', kind: 'reject_once' }],
  };
  await installAcpMock(page, { conversations: [
    ...Array.from({ length: 6 }, (_, index) => snapshot({ id: 'idle-' + index })),
    snapshot({ id: 'approval', state: 'waiting_permission', pending: ['confirm-1'], timeline: [
      toolItem('test', { title: 'run tests', toolKind: 'execute', status: 'pending', permission }),
    ] }),
  ] });
  await openWorkbench(page);
  await expect(page.locator('[role="tab"][data-session-id="approval"]')).toBeAttached();
  await openHome(page);
  const first = page.locator('[data-home-section="recent"] li').first();
  await expect(first).toHaveAttribute('data-live-session', 'approval');
  await expect(first).toHaveAttribute('data-activity', 'waiting');
  await first.getByRole('button').click();
  await expect(page.locator('[role="tab"][data-session-id="approval"]')).toHaveAttribute('aria-selected', 'true');
});

test('search highlights the name and keeps the selected task and IME composition intact', async ({ page }) => {
  await open(page);
  const box = composer(page);
  const draft = box.getByRole('textbox', { name: '要做的事' });
  await draft.fill('保持这条任务');
  const repositories = page.locator('[data-business-workspaces]');
  const search = repositories.getByRole('textbox', { name: '搜索仓库名称或路径' });
  await search.fill('harbor gateway');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).locator('strong mark')).toHaveText(['harbor', 'gateway']);
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await search.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await expect(search).toHaveValue('harbor gateway');
  await search.press('ArrowDown');
  await expect(rows(page).locator('[data-row-primary]')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(search).toBeFocused();
  const choose = rows(page).getByRole('button', { name: /输入任务/ });
  await expect(page.locator('[data-repository-id] [aria-current="location"]')).toHaveCount(0);
  await choose.click();
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue('保持这条任务');
  await expect(choose).toHaveAttribute('aria-current', 'location');
  // Not by colour alone.
  await expect(choose.locator('svg')).toHaveCount(1);
  await expect(box.getByRole('button', { name: '在哪里做' })).toContainText('harbor-gateway');
  await repositories.getByRole('button', { name: '清空搜索' }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await repositories.getByRole('button', { name: /^仓库/ }).press('ArrowRight');
  const directories = page.getByRole('button', { name: /^单独目录/ });
  await expect(directories).toBeFocused();
  await directories.press('ArrowLeft');
  await expect(repositories.getByRole('button', { name: /^仓库/ })).toBeFocused();
  expect(await launches(page)).toEqual([]);
});

test('a repository shortcut opens only sessions from its own checkout', async ({ page }) => {
  const data = homeData();
  const base = data.workspaces[0].repositories[4].locations[0];
  const live = [base.path, base.path, base.worktrees[1].path].map((directory, index) => ({
    id: 'session-' + index, toolId: 'codex', projectId: null, directory, mode: 'normal',
    running: true, exitCode: null, startedAt: 1 + index,
  }));
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { data: { ...data, live } });
  await page.goto('/');
  await expect(page.locator('[data-session-id="session-0"]').first()).toBeVisible();
  await openHome(page);
  const repo = page.locator('[data-repository-id="repo-4"]');
  const shortcut = repo.locator('[data-repo-sessions]');
  await expect(shortcut).toHaveAttribute('data-repo-sessions', '2');
  await repo.hover();
  await shortcut.getByRole('button').click();
  await expect(page.getByRole('menuitem')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(shortcut.getByRole('button')).toBeFocused();
  await repo.locator('select').click({ trial: true });
  await repo.locator('select').selectOption(base.worktrees[1].path);
  await expect(shortcut).toHaveAttribute('data-repo-sessions', '1');
  await shortcut.getByRole('button').click();
  await expect(page.locator('[role="tab"][data-session-id="session-2"]')).toHaveAttribute('aria-selected', 'true');
  expect(await launches(page)).toEqual([]);
});

test('the worktree launcher uses the chosen checkout even for a project with a saved main folder', async ({ page }) => {
  const data = homeData();
  const location = data.workspaces[0].repositories[15].locations[0];
  const checkout = location.worktrees[1].path;
  expect(location.projectId).toBeTruthy();
  await open(page, { data });
  const repo = page.locator('[data-repository-id="repo-15"]');
  await repo.locator('select').selectOption(checkout);
  await repo.hover();
  await repo.locator('[data-workspace-worktree-launch]').click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher.locator('[data-launcher-inline-worktree]')).toBeVisible();
  await expect(launcher.locator('[data-launcher-inline-base]')).toHaveAttribute('data-value', 'origin/main');
  const reads = await page.evaluate(() => (window as any).__homeCalls
    .filter((call: any) => call.command === 'worktree_base_preview').map((call: any) => call.args.directory));
  expect(reads.at(-1)).toBe(checkout);
  expect(await launches(page)).toEqual([]);
});

test('the checkout, session shortcut and launch controls can all be clicked on a small grid card', async ({ page }) => {
  await page.setViewportSize({ width: 1210, height: 840 });
  const data = homeData();
  const directory = data.workspaces[0].repositories[15].locations[0].path;
  const live = [{ id: 'dev', toolId: 'codex', projectId: null, directory, mode: 'normal', running: true, exitCode: null, startedAt: 1 }];
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, {
    data: { ...data, live },
    storage: { 'cliora:workspace-view-mode': 'grid', 'cliora:language': 'en', 'cliora:interface-density': 'relaxed' },
  });
  await page.goto('/');
  await expect(page.locator('[role="tab"][data-session-id="dev"]')).toBeVisible();
  await openHome(page);
  const card = page.locator('[data-view="grid"] [data-repository-id="repo-15"]');
  await card.hover();
  for (const selector of ['select', '[data-repo-sessions] button', 'button[data-row-primary]']) {
    await card.locator(selector).click({ trial: true });
  }
  await card.locator('[data-repo-sessions] button').click();
  await expect(page.locator('[role="tab"][data-session-id="dev"]')).toHaveAttribute('aria-selected', 'true');
  expect(await launches(page)).toEqual([]);
});

test('a new user can still choose CLIs in the settings, and a closed guide does not come back', async ({ page }) => {
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, {
    tools: [], data: { projects: [], workspaces: [], live: [], recent: [] },
  });
  await page.goto('/');
  const setup = page.locator('[data-setup-cli]');
  await setup.getByRole('button', { name: '在设置中选择' }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings.locator('#settings-managed')).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await setup.getByRole('button', { name: '去首页' }).click();
  const guide = page.getByRole('region', { name: '首次使用引导' });
  await expect(guide).toContainText('勾选要用的 CLI 并启用');
  await expect(guide.getByRole('button', { name: '新建配置' })).toHaveCount(0);
  await guide.getByRole('button', { name: '关闭引导' }).click();
  await expect(guide).toHaveCount(0);
  await page.reload();
  await openHome(page);
  await expect(page.getByText('尚未管理工具', { exact: true })).toBeVisible();
  await expect(guide).toHaveCount(0);
});

test('the tool list keeps the profile and its dropdown legible next to the launch controls', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cliora:language', 'en');
    localStorage.setItem('cliora:interface-density', 'relaxed');
  });
  await open(page, { data: homeData({ business: false, directories: 0 }) });
  const tools = page.locator('[data-home-section="tools"]');
  const profile = tools.getByRole('button', { name: 'Switch Claude Code profile' });
  const row = tools.locator('[data-tool-row]').filter({ has: page.getByRole('button', { name: 'Manage Claude Code' }) });
  await expect(profile).toBeVisible();
  for (const width of [770, 1080, 1356, 1500]) {
    await page.setViewportSize({ width, height: 900 });
    await row.hover();
    const dims = await profile.evaluate(node => {
      const title = node.querySelector('span > span')!;
      return { clipped: title.scrollWidth - title.clientWidth, chevron: parseFloat(getComputedStyle(node).paddingRight) };
    });
    expect(dims.clipped, `width ${width}`).toBeLessThanOrEqual(1);
    expect(dims.chevron).toBeGreaterThanOrEqual(18);
  }
  await tools.getByRole('button', { name: 'Manage Claude Code' }).click();
  await expect(page.locator('[data-tools-page]')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Configuration', exact: true })).toHaveAttribute('aria-selected', 'true');
  expect(await launches(page)).toEqual([]);
});

test('onboarding shares a pending scan with settings, offers retry and respects a deselection on rescan', async ({ page }) => {
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, {
    tools: [], data: { projects: [], workspaces: [], live: [], recent: [] },
  });
  await page.addInitScript(() => {
    const host = window as any;
    const { invoke } = host.__TAURI_INTERNALS__;
    const registered = ['codex', 'claude_code'].map(id => ({ id, name: id, interfaceFormats: [], launchForm: 'terminal' }));
    const catalog = { registered, managedIds: [], preservedUnknown: [] };
    host.scans = 0;
    host.enabled = [];
    host.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'list_cli_adapters') return structuredClone(catalog);
      if (command === 'set_registered_managed_tools') {
        host.enabled.push(args.managedIds);
        catalog.managedIds = args.managedIds;
        return structuredClone(catalog);
      }
      if (command === 'scan_installed_tools_fast') {
        host.scans++;
        if (host.scans === 1) return new Promise((_, reject) => { host.failScan = () => reject({ message: 'unavailable' }); });
        return registered.map(tool => ({ toolId: tool.id, name: tool.name, installed: true, managed: false, version: 'v1.2.3', capabilities: { acp: true } }));
      }
      return invoke(command, args);
    };
  });
  await page.goto('/');
  await page.locator('[data-setup-cli]').getByRole('button', { name: '去首页' }).click();
  const guide = page.getByRole('region', { name: '首次使用引导' });
  await expect(guide.getByText(/正在查找本机/)).toBeVisible();
  await guide.getByRole('button', { name: '在设置中选择' }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings.locator('#settings-managed')).toBeVisible();
  expect(await page.evaluate(() => (window as any).scans)).toBe(1);
  await page.evaluate(() => (window as any).failScan());
  await expect(settings.getByText(/本机 CLI 探测失败/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(guide.getByText(/本机 CLI 探测失败/)).toBeVisible();
  await expect(guide.getByText(/没有检测到/)).toHaveCount(0);
  const rescan = guide.getByRole('button', { name: '重新检测' });
  await guide.getByRole('button', { name: '重试' }).click();
  const first = guide.locator('[data-scan-tool="codex"]');
  await expect(first).toContainText('v1.2.3');
  await first.getByRole('checkbox').uncheck();
  await rescan.click();
  await expect(rescan).toBeEnabled();
  await expect(first.getByRole('checkbox')).not.toBeChecked();
  await guide.getByRole('button', { name: '启用所选 (1)' }).click();
  await expect(guide.getByText('已启用 1 款 CLI', { exact: false })).toBeVisible();
  expect(await page.evaluate(() => (window as any).enabled)).toEqual([['claude_code']]);
});
