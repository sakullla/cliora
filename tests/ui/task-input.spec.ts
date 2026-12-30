import type { Locator, Page } from '@playwright/test';
import { installAcpMock, openWorkbench } from './acpMock';
import { openHome } from './loadApp';
import { expect, test } from './sharedPage';

const entries = '[data-launcher-mention-menu]';
const commands = '[data-launcher-slash-menu]';
const requests = (page: Page) => page.evaluate(() => (window as any).__acpTest.launches);

async function placeCursor(field: Locator, offset: number) {
  await field.evaluate((node: HTMLTextAreaElement, pos) => node.setSelectionRange(pos, pos), offset);
  await expect.poll(() => field.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe(offset);
}

/** Each gate is released by the test, so a slow local read never relies on machine speed. */
async function setup(page: Page) {
  await installAcpMock(page, {
    conversations: [],
    promptFixtures: [{ id: 'guide', title: '部署检查', preview: '仅摘要…', body: '核对配置和回退步骤', version: 7 }],
  });
  await page.addInitScript(() => {
    const app = window as any;
    const bridge = app.__TAURI_INTERNALS__;
    const original = bridge.invoke;
    const state = app.__suggestions = {
      pending: {} as Record<string, () => void>,
      completed: [] as string[],
      versions: [] as number[],
      usage: [] as string[],
      holdPrompt: false,
      failPrompt: false,
      failFiles: false,
    };
    async function pause(key: string) {
      await new Promise<void>(resolve => { state.pending[key] = resolve; });
      delete state.pending[key];
      state.completed.push(key);
    }
    bridge.invoke = async (command: string, args: any = {}) => {
      if (command === 'list_projects') return ['Alpha', 'Beta'].map((name, index) => ({
        id: name, name, path: 'C:/work/' + name, available: true, lastOpened: 100 - index,
        preferredTool: 'codex', modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {},
      }));
      if (command === 'workspace_list_files') {
        const folder = args.directory.split('/').pop();
        if (args.query === 'slow' && folder === 'Alpha') await pause('files');
        if (state.failFiles) throw { message: '读取中断' };
        const files = Array.from({ length: 20 }, (_, index) => `${folder}/${args.query}/Item ${index}.ts`);
        return { files, truncated: false, source: 'git' };
      }
      if (command === 'workspace_git_changes') {
        await pause('git');
        return { available: true, files: [{ path: 'app.ts', status: 'modified' }], branch: 'main', truncated: false };
      }
      if (command === 'get_prompt') {
        state.versions.push(args.expectedVersion);
        if (state.holdPrompt) await pause('prompt');
        if (state.failPrompt) throw { message: '读取中断' };
      }
      if (command === 'record_prompt_usage') state.usage.push(args.id);
      return original(command, args);
    };
  });
  await openWorkbench(page);
  const field = page.locator('[data-launcher-input]');
  await expect(field).toBeVisible();
  return field;
}

async function waitForRead(page: Page, key: string) {
  await expect.poll(() => page.evaluate(name => !!(window as any).__suggestions.pending[name], key)).toBe(true);
}
async function release(page: Page, key: string) {
  await page.evaluate(name => (window as any).__suggestions.pending[name](), key);
  await expect.poll(() => page.evaluate(name => (window as any).__suggestions.completed.includes(name), key)).toBe(true);
}

async function pick(page: Page, name: string) {
  await page.locator('[data-workbench-launcher]').getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: new RegExp(name) }).first().click();
}

test('files never leak between queries or folders and Enter cannot launch through a pending lookup', async ({ page }) => {
  const field = await setup(page);
  await pick(page, 'Alpha');
  const list = page.locator(entries);
  await field.fill('查阅 @ready');
  await expect(list.getByRole('option').first()).toHaveText('Alpha/ready/Item 0.ts');
  await field.fill('查阅 @slow');
  await waitForRead(page, 'files');
  await expect(list).not.toContainText('Alpha/ready');
  await field.press('Enter');
  await field.press('Control+Enter');
  await expect(field).toHaveValue('查阅 @slow');
  await expect(list.getByRole('status')).toContainText('正在读取');
  await field.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(field).toBeFocused();
  await pick(page, 'Beta');
  await field.fill('核对 @slow');
  await expect(list.getByRole('option')).toHaveCount(20);
  await release(page, 'files');
  await field.press('ArrowUp');
  const selected = list.locator('[aria-selected="true"]');
  await expect(selected).toHaveText('Beta/slow/Item 19.ts');
  await expect(selected).toBeInViewport({ ratio: 1 });
  await expect(field).toHaveAttribute('aria-activedescendant', (await selected.getAttribute('id'))!);
  await field.press('Tab');
  await expect(field).toHaveValue('核对 @"Beta/slow/Item 19.ts" ');
  await expect(list).toHaveCount(0);
  expect(await requests(page)).toEqual([]);
});

test('a failed file lookup can be retried from the list without losing the query', async ({ page }) => {
  const field = await setup(page);
  await pick(page, 'Alpha');
  await page.evaluate(() => { (window as any).__suggestions.failFiles = true; });
  await field.fill('查找 @index');
  const list = page.locator(entries);
  await expect(list.getByRole('alert')).toContainText('无法读取此目录');
  await field.press('Enter');
  await expect(field).toHaveValue('查找 @index');
  await page.evaluate(() => { (window as any).__suggestions.failFiles = false; });
  await list.getByRole('button', { name: '重试读取' }).click();
  await expect(list.getByRole('option').first()).toHaveText('Alpha/index/Item 0.ts');
  await expect(field).toBeFocused();
  await field.press('Enter');
  await expect(field).toHaveValue('查找 @"Alpha/index/Item 0.ts" ');
  expect(await requests(page)).toEqual([]);
});

test('Git changes are offered only after a read confirms there is something to attach', async ({ page }) => {
  const field = await setup(page);
  await pick(page, 'Alpha');
  await field.fill('看看 @git');
  await waitForRead(page, 'git');
  const list = page.locator(entries);
  await expect(list).not.toContainText('暂无未提交变更');
  await expect(list.getByRole('option', { name: /Git 变更/ })).toHaveCount(0);
  await release(page, 'git');
  await list.getByRole('option', { name: /Git 变更/ }).click();
  await expect(field).toHaveValue('看看 ');
  await expect(page.locator('[data-launcher-attachments]')).toContainText('git:main (1)');
  expect(await requests(page)).toEqual([]);
});

test('a prompt read is versioned, never inserts a preview after failure, and respects later edits', async ({ page }) => {
  const field = await setup(page);
  const list = page.locator(entries);
  await page.evaluate(() => { (window as any).__suggestions.holdPrompt = true; });
  await field.fill('请 @部署');
  await list.getByRole('option', { name: /部署检查/ }).click();
  await waitForRead(page, 'prompt');
  await expect(page.locator('[data-launcher-submit]')).toBeDisabled();
  await field.press('Control+Enter');
  await field.fill('保留这段较晚写入的草稿');
  await release(page, 'prompt');
  await expect(field).toHaveValue('保留这段较晚写入的草稿');
  expect(await page.evaluate(() => (window as any).__suggestions.usage)).toEqual([]);
  await page.evaluate(() => { Object.assign((window as any).__suggestions, { holdPrompt: false, failPrompt: true }); });
  await field.fill('请 @部署 再提交');
  await placeCursor(field, '请 @部署'.length);
  await list.getByRole('option', { name: /部署检查/ }).click();
  await expect(list.getByRole('alert')).toContainText('无法读取提示词');
  await expect(field).toHaveValue('请 @部署 再提交');
  await page.evaluate(() => { (window as any).__suggestions.failPrompt = false; });
  await list.getByRole('button', { name: '重试读取' }).click();
  await expect(field).toHaveValue('请 核对配置和回退步骤 再提交');
  await expect(field).toBeFocused();
  expect(await field.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe('请 核对配置和回退步骤'.length);
  expect(await page.evaluate(() => (window as any).__suggestions.versions)).toEqual([7, 7, 7]);
  expect(await page.evaluate(() => (window as any).__suggestions.usage)).toEqual(['guide']);
  expect(await requests(page)).toEqual([]);
});

test('slash Enter inserts a starter, preserves following text and ignores an IME confirmation', async ({ page }) => {
  const field = await setup(page);
  await field.fill('/pl 保留我的任务');
  await placeCursor(field, 3);
  const list = page.locator(commands);
  await expect(list.getByRole('option')).toHaveCount(1);
  await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await field.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, ctrlKey: true });
  await expect(field).toHaveValue('/pl 保留我的任务');
  await field.press('Enter');
  await expect(field).toHaveValue('/plan 保留我的任务');
  await expect(list).toHaveCount(0);
  await field.fill('/rev');
  await field.press('Tab');
  await expect(field).toHaveValue(/^\/review 审查/);
  await field.fill('@找不到');
  await expect(page.locator(entries)).toContainText('没有匹配');
  await field.press('Enter');
  await expect(field).toHaveValue('@找不到');
  await field.press('Escape');
  await expect(page.locator(entries)).toHaveCount(0);
  expect(await requests(page)).toEqual([]);
});

test('Home can compose from a saved prompt and a task starter before opening the workbench', async ({ page }) => {
  await setup(page);
  await openHome(page);
  const field = page.locator('[data-home-composer] textarea');
  await field.fill('/te');
  await field.press('Enter');
  await expect(field).toHaveValue(/^\/test /);
  await field.fill('检查 @部署');
  await page.locator(entries).getByRole('option', { name: /部署检查/ }).click();
  await expect(field).toHaveValue('检查 核对配置和回退步骤');
  expect(await requests(page)).toEqual([]);
});

test('a draft turns a recent project into a folder choice and Git context stays tied to that folder', async ({ page }) => {
  const field = await setup(page);
  await field.fill('检查并保留我写的任务');
  const alpha = page.locator('[data-launcher-quick-project="Alpha"]');
  await alpha.click();
  await expect(page.locator('[data-launcher-composer-lead] button').first()).toHaveAttribute('data-value', 'project:Alpha');
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('检查并保留我写的任务');
  await field.fill('变更 @git');
  await waitForRead(page, 'git');
  await release(page, 'git');
  await page.locator(entries).getByRole('option', { name: /Git 变更/ }).click();
  await page.locator('[data-launcher-quick-project="Beta"]').click();
  await expect(page.locator('[data-launcher-attachments-blocked]')).toContainText('其他目录或主机');
  await expect(page.locator('[data-launcher-submit]')).toBeDisabled();
  await field.press('Control+Enter');
  expect(await requests(page)).toEqual([]);
  await alpha.click();
  await expect(page.locator('[data-launcher-attachments-blocked]')).toHaveCount(0);
  await page.locator('[data-launcher-submit]').click();
  await expect.poll(() => requests(page)).toHaveLength(1);
  const launch = (await requests(page))[0];
  expect(launch.projectId).toBe('Alpha');
  expect(launch.initialPrompt).toContain('git:main (1)');
  expect(launch.initialPrompt).toContain('变更');
});

test('toolbar shortcuts do not edit on open or Escape and insert around the original caret', async ({ page }) => {
  const field = await setup(page);
  await field.fill('原有任务');
  await page.locator('[data-launcher-trigger="/"]').click();
  await expect(page.locator(commands)).toBeVisible();
  await expect(field).toHaveValue('原有任务');
  await field.press('Escape');
  await expect(field).toHaveValue('原有任务');
  await page.locator('[data-launcher-trigger="/"]').click();
  await page.locator(commands).getByRole('option', { name: /review/ }).click();
  await expect(field).toHaveValue('/review 原有任务');
  await placeCursor(field, '/review 原有'.length);
  await page.locator('[data-launcher-trigger="@"]').click();
  await page.locator(entries).getByRole('option', { name: /部署检查/ }).click();
  await expect(field).toHaveValue('/review 原有核对配置和回退步骤任务');
  expect(await requests(page)).toEqual([]);
});

test('an empty quick launch still opens the selected project directly', async ({ page }) => {
  await setup(page);
  await page.locator('[data-launcher-quick-project="Beta"]').click();
  await expect.poll(() => requests(page)).toHaveLength(1);
  expect((await requests(page))[0]).toMatchObject({ projectId: 'Beta', directory: 'C:/work/Beta' });
});
