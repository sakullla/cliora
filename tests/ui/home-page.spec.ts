import type { Page } from '@playwright/test';
import { homeData, installHomeFixtures } from '../../scripts/capture-home-fixtures.mjs';
import { installAcpMock, snapshot, toolItem } from './acpMock';
import { openHome } from './loadApp';
import { expect, freshPage, test } from './sharedPage';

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
const launches = (page: Page) => page.evaluate(() => (window as any).__homeCalls.filter((call: any) => /^(launch_|start_|create_|acp_(?!config_catalog_list|endpoints|custom_agents_enabled))/.test(call.command)));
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
  // One primary action on the page.
  await expect(page.locator('main.content [data-variant="primary"]').filter({ visible: true })).toHaveCount(1);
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

test('a narrow home prompt keeps the CLI and branch readable and resizes a wrapped draft', async ({ page }) => {
  const data = homeData();
  const repo = data.workspaces[0].repositories[0];
  repo.name = 'marketplace-subscription-billing-profiles-enterprise-website-client';
  await page.addInitScript(() => { localStorage.setItem('cliora:language', 'en'); });
  await page.setViewportSize({ width: 1440, height: 780 });
  await open(page, { data, yolo: true });
  await page.evaluate(() => { document.documentElement.dataset.density = 'relaxed'; });
  const bar = composer(page);
  const target = bar.locator('[data-select-trigger][data-value^="repo:"]');
  const cli = bar.locator('[data-select-trigger][data-value="claude_code"]');
  const branch = bar.locator('[data-select-trigger]').filter({ hasText: /^main$/ });
  const draft = bar.getByRole('textbox');
  const text = 'Check the billing settings before switching to the new application. '.repeat(4);
  await expect(target).toContainText(repo.name);
  await draft.fill(text);
  const original = (await draft.boundingBox())!.height;
  for (const width of [761, 900, 720, 1160]) {
    await page.setViewportSize({ width, height: 780 });
    for (const control of [branch, cli]) {
      const cropped = await control.evaluate(el => [...el.querySelectorAll('span')].some(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1));
      expect(cropped, width + ' ' + await control.innerText()).toBe(false);
    }
    expect((await target.boundingBox())!.width).toBeGreaterThanOrEqual(145);
    await expect(bar.locator('[data-composer-mode="yolo"]')).toBeInViewport();
    await expect.poll(() => draft.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
    if (width === 761) expect((await draft.boundingBox())!.height).toBeGreaterThan(original);
  }
  await page.setViewportSize({ width: 1440, height: 780 });
  await expect.poll(async () => (await draft.boundingBox())!.height).toBe(original);
  await expect(draft).toHaveValue(text);
  expect(await launches(page)).toEqual([]);
});

test('the actions of a repository appear with the pointer or the keyboard and move nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await open(page);
  const row = page.locator('[data-repository-id="repo-2"]');
  const start = row.locator('[data-row-primary]').first();
  const opacity = () => start.evaluate((node) => { let value = 1; for (let at: Element | null = node; at; at = at.parentElement) value *= Number(getComputedStyle(at).opacity); return value; });
  await page.mouse.move(0, 0);
  await expect.poll(opacity).toBe(0);
  const height = (await row.boundingBox())!.height;
  await row.hover();
  await expect.poll(opacity).toBe(1);
  expect((await row.boundingBox())!.height).toBe(height);
  await page.mouse.move(0, 0);
  await expect.poll(opacity).toBe(0);
  // From the row before, Tab alone reaches the actions, and they are visible when it does.
  await row.getByRole('button', { name: /的更多操作$/ }).focus();
  await page.keyboard.press('Tab');
  await expect(start).toBeFocused();
  await expect.poll(opacity).toBe(1);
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

test('a repository name brings its checkout and CLI to the draft and only Enter launches it', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 560 });
  await open(page);
  const box = composer(page);
  const task = box.getByRole('textbox');
  await task.fill('确认付款回调');
  const repositories = page.locator('[data-business-workspaces]');
  await repositories.getByRole('button', { name: '启动工具' }).click();
  await page.getByRole('option', { name: 'Codex' }).click();
  const row = repositories.locator('[data-repository-id="repo-15"]');
  const checkout = '/Users/demouser/work/aurora/aurora-api-payments-review';
  await row.getByRole('combobox').selectOption(checkout);
  await row.getByRole('button', { name: '在「aurora-api-payments」中输入任务' }).click();
  await expect(task).toBeFocused();
  await expect(task).toHaveValue('确认付款回调');
  await expect(box).toBeInViewport({ ratio: 1 });
  await expect(box.getByRole('button', { name: '在哪里做' })).toContainText('aurora-api-payments');
  await expect(box.getByRole('button', { name: '分支或工作树' })).toContainText('feature/review');
  await expect(box.getByRole('button', { name: '用哪个 CLI' })).toContainText('Codex');
  expect(await launches(page)).toEqual([]);
  await task.press('Enter');
  await expect.poll(() => launches(page)).toHaveLength(1);
  const [launch] = await launches(page);
  expect(launch.args.request).toMatchObject({ directory: checkout, toolId: 'codex', initialPrompt: '确认付款回调' });
});

test('the home sections share one settings read and a terminal resume uses the CLI’s own mode', async ({ page }) => {
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { data: homeData(), yolo: true });
  await page.goto('/');
  await page.evaluate(() => { (window as any).__homeCalls.length = 0; });
  await openHome(page);
  const recent = page.locator('[data-home-section="recent"]');
  await expect(composer(page).locator('[data-composer-mode="yolo"]')).toBeVisible();
  await expect(page.locator('[data-tool-row]').first()).toBeVisible();
  await expect(rows(page).first()).toBeVisible();
  const reads = () => page.evaluate(() => (window as any).__homeCalls.filter((call: any) => call.command === 'get_launch_settings').length);
  expect(await reads()).toBe(1);
  // A new conversation has no declared ACP YOLO mode. The terminal can resume with YOLO.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cliora:launch-settings-changed', {
    detail: { selected: 'workbench', terminals: [], interaction: 'acp', projectMode: 'yolo', cliMode: 'yolo' },
  })));
  await expect(composer(page).locator('[data-composer-mode="yolo"]')).toHaveCount(0);
  await expect(recent.getByRole('button', { name: /^继续会话/ }).first()).toHaveAccessibleName(/YOLO/);
  const row = rows(page).first();
  await row.getByRole('button', { name: /的更多操作$/ }).click();
  await page.getByRole('menuitem', { name: '以 YOLO 恢复最近会话' }).click();
  await expect.poll(() => launches(page)).toHaveLength(1);
  expect((await launches(page))[0].args.request).toMatchObject({ mode: 'yolo', resumeLatest: true, worktreeIntent: 'given' });
  expect(await reads()).toBe(1);
});

test('a removed checkout never redirects a draft to the main branch', async ({ page }) => {
  await open(page);
  const box = composer(page);
  const task = box.getByRole('textbox');
  await task.fill('只检查 review 工作树');
  const row = page.locator('[data-repository-id="repo-15"]');
  await row.getByRole('combobox').selectOption({ label: 'feature/review · 工作树' });
  await row.getByRole('button', { name: /中输入任务$/ }).click();
  await expect(box.getByRole('button', { name: '分支或工作树' })).toContainText('feature/review');
  await page.locator('.nav button[aria-label="工作台"]').click();
  await expect(box).toHaveCount(0);
  await page.evaluate(() => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = async (command: string, args: unknown) => {
      const data = await invoke(command, args);
      const workspace = command === 'list_business_workspaces' ? data[0] : command === 'refresh_workspace_manifest' ? data : null;
      if (workspace?.id === 'aurora') workspace.repositories[15].locations[0].worktrees.pop();
      return data;
    };
  });
  await openHome(page);
  await expect(box.getByRole('status')).toContainText('所选工作树已不可用');
  await expect(task).toHaveValue('只检查 review 工作树');
  const start = box.getByRole('button', { name: '开始', exact: true });
  await expect(start).toBeDisabled();
  await task.press('Enter');
  expect(await launches(page)).toEqual([]);
  await box.getByRole('button', { name: '分支或工作树' }).click();
  await page.getByRole('option', { name: /^develop/ }).click();
  await expect(start).toBeEnabled();
  await expect(task).toHaveValue('只检查 review 工作树');
});

test('a keyboard choice prepares a directory without losing the draft or offering a missing folder', async ({ page }) => {
  await open(page, { data: homeData({ business: false }) });
  const task = composer(page).getByRole('textbox');
  await task.fill('整理文档');
  const folder = page.getByRole('button', { name: '在「dotfiles」中输入任务' });
  await folder.press('Enter');
  await expect(task).toBeFocused();
  await expect(task).toHaveValue('整理文档');
  await expect(composer(page).getByRole('button', { name: '在哪里做' })).toContainText('dotfiles');
  await expect(composer(page).getByRole('button', { name: '用哪个 CLI' })).toContainText('Codex');
  await expect(page.locator('[data-project-id="dir-3"]').getByRole('button', { name: '重新关联', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '在「old-prototype」中输入任务' })).toHaveCount(0);
  expect(await launches(page)).toEqual([]);
});

test('identical project names keep the distinguishing folder in recent rows and the chosen target', async ({ page }) => {
  const data = homeData({ business: false });
  for (const [index, team] of ['alpha', 'beta'].entries()) {
    const path = `/work/${team}/services/api`;
    Object.assign(data.projects.find((project: { id: string }) => project.id === `dir-${index}`), { name: 'api', path });
    data.recent[index].cwd = path;
  }
  await open(page, { data });
  const recent = page.locator('[data-home-section="recent"]');
  await expect(recent).toContainText('…/alpha/services/api');
  await expect(recent).toContainText('…/beta/services/api');
  await page.locator('[data-project-id="dir-1"]').getByRole('button', { name: '在「api」中输入任务' }).click();
  const place = composer(page).getByRole('button', { name: '在哪里做' });
  await expect(place).toContainText('…/beta/services/api');
  await place.click();
  await expect(page.getByRole('option', { name: /alpha\/services\/api/ })).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.locator('.nav button[aria-label="工作台"]').click();
  await expect(page.locator('[data-launcher-quick-project="dir-0"]')).toContainText('…/alpha/services/api');
  await expect(page.locator('[data-launcher-quick-project="dir-1"]')).toContainText('…/beta/services/api');
  await expect(page.locator('[data-launcher-quick-project="dir-2"] small')).toHaveCount(0);
  expect(await launches(page)).toEqual([]);
});

test('home keeps unsent work with each host and offers local resume only on this device', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await open(page, { remote: true });
  const field = composer(page).getByRole('textbox');
  const target = composer(page).getByRole('button', { name: '在哪里做' });
  const resume = page.getByRole('button', { name: '恢复指定会话', exact: true });
  const picker = page.locator('.sidebar-host .host-switcher-trigger');
  const change = async (host: string) => {
    await picker.click();
    await page.locator('[data-host-picker]').getByRole('option').filter({ hasText: host }).first().click();
    await expect(picker).toContainText(host);
  };
  await page.locator('[data-project-id="remote:r1"]').getByRole('button', { name: /中输入任务$/ }).click();
  await expect(target).toHaveAttribute('data-value', 'remote:r1');
  await field.fill('Check the remote staging build');
  await change('本机');
  await expect(field).toHaveValue('');
  await expect(target).toHaveAttribute('data-value', /^repo:/);
  await field.fill('Review local UI changes');
  await resume.click();
  await page.locator('#home-resume-by-id input').fill('local-id-only');
  await change('构建机-07');
  await expect(field).toHaveValue('Check the remote staging build');
  await expect(target).toHaveAttribute('data-value', 'remote:r1');
  await expect(resume).toHaveCount(0);
  await expect(page.locator('#home-resume-by-id')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '全部记录', exact: true })).toBeVisible();
  await change('本机');
  await expect(field).toHaveValue('Review local UI changes');
  await expect(resume).toHaveAttribute('aria-expanded', 'false');
  expect(await launches(page)).toEqual([]);
});

test('choosing a remote folder stays on its host and does not start a session', async ({ page }) => {
  await open(page, { remote: true });
  const folder = page.locator('[data-project-id="remote:r1"]');
  await folder.getByRole('button', { name: /中输入任务$/ }).click();
  await expect(composer(page).getByRole('textbox')).toBeFocused();
  await expect(composer(page).getByRole('button', { name: '在哪里做' })).toHaveAttribute('data-value', 'remote:r1');
  await expect(page.getByRole('button', { name: '恢复指定会话', exact: true })).toHaveCount(0);
  await expect(composer(page).getByRole('button', { name: '分支或工作树' })).toHaveCount(0);
  expect(await launches(page)).toEqual([]);
});

test('resume by ID fits below the heading even when the page has no room below the cards', async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('cliora:language', 'en'); });
  await page.setViewportSize({ width: 720, height: 480 });
  await open(page, { yolo: true });
  await page.evaluate(() => { document.documentElement.dataset.density = 'relaxed'; });
  const recent = page.locator('[data-home-section="recent"]');
  const toggle = recent.getByRole('button', { name: 'Resume a session' });
  const area = page.locator('#home-resume-by-id');
  for (const width of [720, 761]) {
    await page.setViewportSize({ width, height: 480 });
    await toggle.click();
    await expect(area.getByRole('textbox')).toBeFocused();
    await expect(area.getByRole('button', { name: 'Resume with YOLO' })).toBeInViewport({ ratio: 1, timeout: 1500 });
    await expect(area.getByRole('button', { name: 'Resume normally' })).toBeInViewport({ ratio: 1 });
    await expect(toggle).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(toggle).toBeFocused();
  }
});

test('a project without indexed history identifies the actual resume mode and keeps its ID on Escape', async ({ page }) => {
  await page.setViewportSize({ width: 761, height: 480 });
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { data: homeData({ business: false }), yolo: true });
  await page.addInitScript(() => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = async (command: string, args: unknown) => {
      const result = await invoke(command, args);
      if (command === 'list_cli_adapters') {
        result.registered[0].history = { state: 'unsupported', reason: '此工具不提供历史索引' };
      }
      return result;
    };
  });
  await page.goto('/');
  await openHome(page);
  const row = page.locator('[data-project-id="dir-0"]');
  const more = row.getByRole('button', { name: 'notes-vault 的更多操作' });
  const show = async () => {
    await more.press('Enter');
    await page.getByRole('menuitem', { name: '按会话 ID 恢复' }).click();
  };
  await show();
  const input = row.getByRole('textbox');
  await expect(input).toBeFocused();
  await input.fill('  session-42  ');
  const submit = row.getByRole('button', { name: 'YOLO 恢复', exact: true });
  await expect(submit).toBeInViewport({ ratio: 1, timeout: 1500 });
  await expect(input).toHaveAccessibleDescription(/跳过审批/);
  await expect(row).toContainText('此工具不提供历史索引');
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await input.dispatchEvent('keydown', { key: 'Enter', repeat: true });
  expect(await launches(page)).toEqual([]);
  await submit.press('Escape');
  await expect(more).toBeFocused();
  await show();
  await expect(input).toHaveValue('  session-42  ');
  await row.getByRole('button', { name: '普通恢复' }).click();
  await expect.poll(() => launches(page)).toHaveLength(1);
  expect((await launches(page))[0].args.request).toMatchObject({ projectId: 'dir-0', sessionId: 'session-42', mode: 'normal' });
});

test('resume by ID shows the actual default, leaves room for the ID and returns focus on Escape', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await open(page, { yolo: true });
  const toggle = page.getByRole('button', { name: '恢复指定会话', exact: true });
  await toggle.click();
  const area = page.locator('#home-resume-by-id');
  const id = area.getByRole('textbox');
  await expect(id).toBeFocused();
  await id.fill('local-session-3fb58908-5736-44ce-936a-62e8a66c9116');
  await expect(area.getByRole('button', { name: 'YOLO 恢复', exact: true })).toBeInViewport();
  await expect(area).toContainText('跳过审批');
  await expect(area.getByRole('button', { name: '普通恢复', exact: true })).toBeEnabled();
  expect((await id.boundingBox())!.width).toBeGreaterThan(390);
  const tool = area.locator('[data-select-trigger]');
  await tool.click();
  await page.keyboard.press('Escape');
  await expect(tool).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(area).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await page.setViewportSize({ width: 1160, height: 780 });
  await toggle.click();
  await expect(id).toHaveValue('local-session-3fb58908-5736-44ce-936a-62e8a66c9116');
  expect((await area.boundingBox())!.height).toBeLessThan(120);
  await area.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(toggle).toBeFocused();
  expect(await launches(page)).toEqual([]);
});

test('more options opens the full launcher with what was entered and starts nothing', async ({ page }) => {
  await open(page);
  await composer(page).getByRole('textbox', { name: '要做的事' }).fill('先别启动');
  await composer(page).getByRole('button', { name: '更多设置' }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.getByRole('textbox').first()).toHaveValue('先别启动');
  expect(await launches(page)).toEqual([]);
});

test('recent session actions leave long titles and paths readable on hover and keyboard focus', async ({ page }) => {
  const data = homeData();
  data.recent[0].title = 'Review the billing settings and fix duplicate notifications on the remote host';
  await page.setViewportSize({ width: 900, height: 680 });
  await page.addInitScript(() => { localStorage.setItem('cliora:language', 'en'); });
  await open(page, { data });
  const first = page.locator('[data-home-section="recent"] li').first();
  const detail = first.getByRole('button').first();
  const resume = first.getByRole('button').last();
  const title = first.locator('strong');
  const original = (await first.boundingBox())!;
  const fits = async () => {
    const text = (await title.boundingBox())!;
    const action = (await resume.boundingBox())!;
    expect(action.x).toBeGreaterThanOrEqual(text.x + text.width);
    expect(text.width).toBeGreaterThanOrEqual(140);
    expect(await first.boundingBox()).toEqual(original);
  };
  await first.hover();
  await fits();
  await page.mouse.move(0, 0);
  await detail.focus();
  await page.keyboard.press('Tab');
  await expect(resume).toBeFocused();
  await fits();
});

test('a missing CLI has a whole status next to the install and recheck actions in English', async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('cliora:language', 'en'); });
  await open(page);
  const row = page.locator('[data-tool-row][data-missing]').first();
  const state = row.locator('[data-status="managedTool.missing"]');
  for (const width of [1060, 1160, 1270, 1440]) {
    await page.setViewportSize({ width, height: 780 });
    await page.evaluate(() => { document.documentElement.dataset.density = 'relaxed'; });
    await row.hover();
    const widthLoss = await state.evaluate(node => [node, ...node.querySelectorAll('*')].reduce((loss, item) => Math.max(loss, item.scrollWidth - item.clientWidth), 0));
    expect(widthLoss, String(width)).toBeLessThanOrEqual(1);
    const box = (await state.boundingBox())!;
    const action = (await row.getByRole('button', { name: /^Install/ }).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(action.x + 1);
  }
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

test('live sessions in same-named folders include the distinguishing part of each path', async ({ page }) => {
  await installAcpMock(page, { conversations: ['north', 'south'].map(id => snapshot({
    id, directory: '/work/' + id + '/services/shared', info: { title: 'Review permissions' },
  })) });
  await page.goto('/');
  await expect(page.locator('[data-session-id="north"]').first()).toBeVisible();
  await openHome(page);
  for (const id of ['north', 'south']) {
    const card = page.locator(`[data-live-session="${id}"] button`);
    await expect(card).toContainText('…/' + id + '/services/shared');
    await expect(card).toHaveAccessibleDescription(new RegExp('/work/' + id + '/services/shared'));
  }
});

test('a session that waits for an answer comes before one that works, each in its own words', async ({ page }) => {
  await installAcpMock(page, { conversations: (['running', 'waiting_permission', 'ready'] as const).map((state, index) => snapshot({ id: `acp-${index}`, state, directory: `/work/service-${index}`, info: { title: `任务 ${index}`, updatedAt: null, usage: null }, ...(state === 'waiting_permission' ? { timeline: [toolItem('call-1', { title: '执行命令', toolKind: 'execute', status: 'pending', permission: { userQuestion: false, requestId: 'perm-1', turnId: 't1', options: [{ id: 'allow', name: '允许', kind: 'allow_once' }], outcome: null } })], pending: ['perm-1'] } : {}) } as never)) });
  await page.goto('/');
  await expect(page.locator('[data-session-id="acp-1"]').first()).toBeVisible();
  await openHome(page);
  const cards = page.locator('[data-home-section="recent"] [data-live-session]');
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toContainText('任务 1');
  await expect(cards.nth(0).locator('[data-state="waiting"]').first()).toBeVisible();
  await expect(cards.nth(1)).toContainText('任务 0');
  await expect(cards.nth(1).locator('[data-state="working"]').first()).toBeVisible();
});

test('the page says when its default skips approvals', async ({ page }) => {
  await open(page, { yolo: true });
  await expect(composer(page).getByText('YOLO', { exact: true })).toBeVisible();
  await expect(page.locator('[data-business-workspaces]').getByText('YOLO', { exact: true }).first()).toBeVisible();
});

test('without a pointer that hovers the actions of a row are there and cover nothing', freshPage('a touch context'), async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 1160, height: 780 }, locale: 'zh-CN' });
  try {
    const page = await context.newPage();
    await open(page);
    const row = page.locator('[data-repository-id="repo-2"]');
    const [name, start] = [(await row.locator('strong').boundingBox())!, (await row.locator('[data-row-primary]').first().boundingBox())!];
    expect(start.x).toBeGreaterThanOrEqual(name.x + name.width);
    await expect(row.locator('[data-row-primary]').first()).toHaveCSS('opacity', '1');
    await expect(row.getByRole('button', { name: /的更多操作$/ })).toHaveCSS('opacity', '1');
  } finally { await context.close(); }
});

test('a CLI that is not installed keeps its state and its way to install clear of each other, with and without hover', freshPage('a touch context'), async ({ browser }) => {
  for (const touch of [true, false]) {
    const context = await browser.newContext({ hasTouch: touch, isMobile: touch, viewport: { width: 1160, height: 780 }, locale: 'zh-CN' });
    try {
      const page = await context.newPage();
      await open(page);
      const row = page.locator('[data-tool-row][data-missing]').first();
      for (const width of [720, 1160, 1920]) {
        await page.setViewportSize({ width, height: 780 });
        await row.scrollIntoViewIfNeeded();
        if (!touch) await row.hover();
        const install = row.getByRole('button', { name: /^去安装/ });
        const more = row.getByRole('button', { name: /更多操作/ });
        const state = row.locator('[data-status="managedTool.missing"]');
        await expect(install).toHaveCSS('opacity', '1');
        await expect(more).toHaveCSS('opacity', '1');
        await expect(state).toBeVisible();
        await expect.poll(async () => {
          const [word, first, last] = [(await state.boundingBox())!, (await install.boundingBox())!, (await more.boundingBox())!];
          return { state: word.x + word.width <= first.x + 1, buttons: first.x + first.width <= last.x + 1 };
        }, { message: `${touch ? 'touch' : 'pointer'} ${width}` }).toEqual({ state: true, buttons: true });
      }
      await row.getByRole('button', { name: /更多操作/ }).click();
      await expect(page.getByRole('menuitem', { name: '重新检测', exact: true })).toBeVisible();
    } finally { await context.close(); }
  }
});
