import type { Page } from '@playwright/test';
import { installAcpMock, openWorkbench } from './acpMock';
import { expect, test } from './sharedPage';

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';
const picture = (name: string) => ({ name, mimeType: 'image/png', buffer: Buffer.from(pixel, 'base64') });
const field = '[data-launcher-input]';
const tray = '[data-launcher-attachments]';
const submit = '[data-launcher-submit]';
const blocked = '[data-launcher-attachments-blocked]';
const launches = (page: Page) => page.evaluate(() => (window as any).__acpTest.launches);

async function open(page: Page) {
  await installAcpMock(page, {
    conversations: [],
    endpoints: [{ id: 'bridge', name: 'Example', url: 'http://127.0.0.1:4312', auth: 'none', enabled: true }],
  });
  await page.addInitScript(() => {
    const app = window as any;
    const bridge = app.__TAURI_INTERNALS__;
    const original = bridge.invoke;
    const state = app.__attachments = {
      picked: ['C:/work/Alpha/notes.md', 'C:/work/Alpha/notes.md'],
      paused: [] as string[],
      resume: {} as Record<string, () => void>,
      completed: [] as string[],
    };
    const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (file: File) {
      const finish = () => {
        this.addEventListener('loadend', () => { state.completed.push(file.name); });
        read.call(this, file);
      };
      if (state.paused.includes(file.name)) state.resume[file.name] = finish;
      else finish();
    };
    bridge.invoke = async (command: string, args: any) => {
      if (command === 'list_projects') return ['Alpha', 'Beta'].map((name, idx) => ({
        id: name, path: 'C:/work/' + name, name, available: true, lastOpened: 100 - idx,
        preferredTool: 'codex', modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {},
      }));
      if (command === 'plugin:dialog|open') return state.picked;
      if (command === 'acp_custom_agents_enabled') return [
        { id: 'local', toolId: 'custom:local', name: 'Example CLI', command: 'example', args: [], enabled: true, confirmed: true },
      ];
      return original(command, args);
    };
  });
  await openWorkbench(page);
  await expect(page.locator(field)).toBeVisible();
  return page.locator('[data-workbench-launcher] input[type=file]');
}

async function chooseFile(page: Page) {
  await page.getByRole('button', { name: '附加文件或图片' }).click();
  await page.locator('[data-launcher-attach-file]').click();
  await expect(page.locator(`${tray} [data-attach-type=file]`)).toHaveCount(1);
}

test('two consecutive image selections wait for bytes and use the live tray after a removal', async ({ page }) => {
  const picker = await open(page);
  await page.locator(field).fill('核对');
  await chooseFile(page);
  await page.evaluate(() => (window as any).__attachments.paused.push('first.png'));
  await page.getByRole('button', { name: '附加文件或图片' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-launcher-attach-image]').click();
  await (await chooser).setFiles(picture('first.png'));
  await expect.poll(() => page.evaluate(() => !!(window as any).__attachments.resume['first.png'])).toBe(true);
  await picker.setInputFiles(picture('second.png'));
  await expect(page.locator(`${tray} [data-attach-type=reading]`)).toHaveCount(2);
  await page.locator(`${tray} [data-attach-type=file] [data-launcher-attach-remove]`).click();
  await expect(page.locator(submit)).toBeDisabled();
  await page.locator(field).press('Control+Enter');
  expect(await launches(page)).toEqual([]);
  await page.evaluate(() => (window as any).__attachments.resume['first.png']());
  await expect(page.locator(submit)).toBeEnabled();
  await expect(page.locator(`${tray} [data-attach-type=file]`)).toHaveCount(0);
  await expect(page.locator(`${tray} [data-image-index="1"]`)).toContainText('first.png');
  await expect(page.locator(`${tray} [data-image-index="2"]`)).toContainText('second.png');
  await page.locator(`${tray} [data-image-index="2"] [data-launcher-attach-ref]`).click();
  await page.locator(`${tray} [data-image-index="1"] [data-launcher-attach-remove]`).click();
  await expect(page.locator(field)).toHaveValue(/图片 2/);
  await page.locator(submit).click();
  await expect.poll(() => launches(page)).toHaveLength(1);
  const request = (await launches(page))[0];
  expect(request.initialPrompt).toBe('核对 [图片 1]');
  expect(request.initialAttachments).toEqual([{ type: 'image', mimeType: 'image/png', dataBase64: pixel }]);
});

test('an unreadable image and a pathless browser file have a visible recovery and cannot become fake paths', async ({ page }) => {
  const picker = await open(page);
  await picker.setInputFiles([
    { name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('bad image') },
    { name: 'empty.png', mimeType: 'image/png', buffer: Buffer.alloc(0) },
    { name: 'unavailable.txt', mimeType: 'text/plain', buffer: Buffer.from('text') },
  ]);
  const alert = page.locator('[data-launcher-attachment-error]');
  await expect(alert).toContainText('无法解码');
  await expect(alert).toContainText('内容为空');
  await expect(alert).toContainText('完整路径');
  await expect(page.locator(tray)).toHaveCount(0);
  await chooseFile(page);
  await expect(alert).toHaveCount(0);
  await page.locator(submit).click();
  await expect.poll(() => launches(page)).toHaveLength(1);
  expect((await launches(page))[0].initialAttachments).toEqual([{ type: 'file', path: 'C:/work/Alpha/notes.md' }]);
});

test('cancelling a pending image cannot restore the chip after the read finishes', async ({ page }) => {
  const picker = await open(page);
  await page.evaluate(() => (window as any).__attachments.paused.push('cancel.png'));
  await picker.setInputFiles(picture('cancel.png'));
  await expect.poll(() => page.evaluate(() => !!(window as any).__attachments.resume['cancel.png'])).toBe(true);
  await page.locator(`${tray} [data-attach-type=reading] button`).click();
  await expect(page.locator(submit)).toBeEnabled();
  await page.evaluate(() => (window as any).__attachments.resume['cancel.png']());
  await expect.poll(() => page.evaluate(() => (window as any).__attachments.completed)).toContain('cancel.png');
  await expect(page.locator(tray)).toHaveCount(0);
});

test('a terminal launch rejects files and pictures and clearing them removes references in both languages', async ({ page }) => {
  const picker = await open(page);
  await chooseFile(page);
  await picker.setInputFiles(picture('one.png'));
  await expect(page.locator(`${tray} [data-attach-type=image]`)).toHaveCount(1);
  await page.locator(field).fill('请核对 [文件 1] [图片 1] [File 1] [Image 1] 资料');
  await page.locator('[data-launcher-interaction]').getByRole('radio', { name: '终端' }).click();
  await expect(page.locator(blocked)).toContainText('终端无法接收');
  await expect(page.locator(submit)).toBeDisabled();
  await page.locator(field).press('Control+Enter');
  expect(await launches(page)).toHaveLength(0);
  await page.locator('[data-launcher-attachments-clear]').click();
  await expect(page.locator(tray)).toHaveCount(0);
  await expect(page.locator(field)).toHaveValue('请核对 资料');
  await expect(page.locator(submit)).toBeEnabled();
});

test('switching to an endpoint or custom agent cannot silently discard attachments', async ({ page }) => {
  const picker = await open(page);
  await page.locator(field).fill('保留草稿');
  await picker.setInputFiles(picture('copy.png'));
  await expect(page.locator(`${tray} [data-attach-type=image]`)).toHaveCount(1);
  await page.locator('[data-launcher-advanced]').click();
  await page.locator('[data-launcher-endpoint]').selectOption('bridge');
  await page.locator('[data-launcher-advanced-done]').click();
  await expect(page.locator(blocked)).toContainText('端点');
  await expect(page.locator(submit)).toBeDisabled();
  await page.locator(field).press('Enter');
  await page.locator(field).press('Control+Enter');
  expect(await page.evaluate(() => (window as any).__acpTest.endpointStarts)).toHaveLength(0);
  await page.locator('[data-endpoint-active] button').click();
  await expect(page.locator(submit)).toBeEnabled();
  await page.locator('[data-launcher-composer-lead] [data-select-trigger]').last().click();
  await page.getByRole('option', { name: /Example CLI/ }).click();
  await expect(page.locator(blocked)).toContainText('自定义 Agent');
  await expect(page.locator(submit)).toBeDisabled();
  await expect(page.locator(field)).toHaveValue('保留草稿');
  await expect(page.locator(tray)).toContainText('copy.png');
  expect(await launches(page)).toHaveLength(0);
});

test('a desktop drop only adds paths over the task box and cannot pass through a modal', async ({ page }) => {
  await open(page);
  const drop = (name: string, target: string) => page.locator(target).evaluate((element, file) => {
    const bounds = element.getBoundingClientRect();
    const { devicePixelRatio: ratio } = window;
    (window as any).__acpDrop([file, file], { x: (bounds.x + 10) * ratio, y: (bounds.y + 10) * ratio });
  }, name);
  await drop('C:/work/outside.md', '[data-launcher-quick-project="Alpha"]');
  await drop('C:/work/task.md', field);
  await expect(page.locator(`${tray} [data-attach-type=file]`)).toHaveCount(1);
  await expect(page.locator(tray)).toContainText('task.md');
  await page.locator('[data-launcher-advanced]').click();
  await drop('C:/work/blocked.md', field);
  await page.locator('[data-launcher-advanced-drawer] textarea').first().press('Control+Enter');
  await expect(page.locator('[data-launcher-advanced-drawer]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-launcher-advanced-drawer]')).toHaveCount(0);
  await expect(page.locator(`${tray} [data-attach-type=file]`)).toHaveCount(1);
  expect(await launches(page)).toHaveLength(0);
});

test('Compare checks attachment scope for both submit paths, then sends only supported payloads to each candidate', async ({ page }) => {
  const picker = await open(page);
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = async (command: string, args: any) => {
      if (command === 'worktree_base_preview') return {
        kind: 'default', reference: 'main', commit: 'b'.repeat(40), shortCommit: 'bbbbbbb',
        remote: null, branch: 'main', proposedBranch: 'task', degraded: null,
        configuredDefault: null, candidates: ['main'], available: true, reason: null,
      };
      return invoke(command, args);
    };
  });
  const project = async (name: string) => {
    await page.getByRole('button', { name: '工作目录 / 项目' }).click();
    await page.getByRole('option', { name: new RegExp(name) }).click();
  };
  await page.locator('[data-launcher-compare-toggle]').click();
  await project('Alpha');
  await expect(page.locator('[data-compare-base-ref]')).toBeVisible();
  await chooseFile(page);
  await picker.setInputFiles(picture('compare.png'));
  await expect(page.locator(tray + ' [data-attach-type=image]')).toHaveCount(1);
  await page.locator(field).fill('检查 [文件 1] [图片 1] 结果');
  const launchButton = page.locator('[data-compare-launch-submit]');
  await expect(launchButton).toBeEnabled();
  await project('Beta');
  await expect(page.locator(blocked)).toBeVisible();
  await expect(launchButton).toBeDisabled();
  await page.locator(field).press('Control+Enter');
  expect(await launches(page)).toHaveLength(0);
  await project('Alpha');
  await expect(page.locator(blocked)).toHaveCount(0);
  const second = page.locator('[data-compare-candidate-row="1"]');
  await second.getByRole('radio', { name: '终端', exact: true }).click();
  await expect(second.locator('[data-compare-candidate-attachment-skip]')).toBeVisible();
  await launchButton.click();
  await expect.poll(() => launches(page)).toHaveLength(2);
  const [chat, terminal] = await launches(page);
  expect(chat.initialPrompt).toBe('检查 [文件 1] [图片 1] 结果');
  expect(chat.initialAttachments).toEqual([
    { type: 'file', path: 'C:/work/Alpha/notes.md' },
    { type: 'image', mimeType: 'image/png', dataBase64: pixel },
  ]);
  expect(terminal.interaction).toBe('terminal');
  expect(terminal.initialPrompt).toBe('检查 结果');
  expect(terminal.initialAttachments).toBeUndefined();
  await expect(page.locator('[data-grid-topology]')).toHaveAttribute('data-grid-topology', '2h');
});
