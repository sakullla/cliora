import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installAcpMock } from './acpMock';

async function openSettings(page: Page) {
  await page.setViewportSize({ width: 720, height: 480 });
  await page.goto('/');
  await page.getByRole('button', { name: '设置', exact: true }).first().click();
  await page.locator('[data-category=hosts]').click();
}

test('endpoint editor offers explicit correction, forgets stale test results and keeps the draft after a failed write', async ({ page }) => {
  await installAcpMock(page, { conversations: [], failEndpointSave: '测试保存失败' });
  await openSettings(page);
  const panel = page.locator('#acp-endpoint-settings');
  const add = panel.getByRole('button', { name: '添加端点' });
  await expect(add).toHaveCount(1);
  await add.click();
  const form = panel.getByRole('form');
  const url = form.getByLabel('端点地址');
  const probe = form.getByRole('button', { name: '测试连接' });
  const save = form.getByRole('button', { name: '保存', exact: true });
  const outcome = form.locator('[data-connection-result]');
  await form.getByLabel('显示名称').fill('Demo');
  await url.fill('http://demo.invalid/?q=canary');
  await probe.click();
  await expect(url).toBeFocused();
  await expect(form).toContainText('移除地址中的查询参数');
  await expect(form.getByRole('button', { name: '改用加密连接' })).toHaveCount(0);
  await url.fill('ws://demo.invalid');
  await form.getByRole('button', { name: '改用加密连接' }).click();
  await form.getByRole('button', { name: '改用 /acp' }).click();
  await form.getByRole('button', { name: '切到 WebSocket' }).click();
  await expect(url).toHaveValue('wss://demo.invalid/acp');
  await form.getByRole('radio', { name: '凭据引用' }).click();
  const reference = form.locator('input[type=password]');
  await reference.fill('not-a-reference');
  await save.click();
  await expect(reference).toBeFocused();
  await expect(form).toContainText('有效凭据引用');
  await reference.fill('connection-42d28845-5d89-44a9-a538-5533fc80b518');
  expect(await page.evaluate(() => (window as any).__acpTest.endpointDraftTests)).toEqual([]);
  await page.evaluate(() => {
    const win = window as any;
    const ipc = win.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    let hold = true;
    ipc.invoke = async (command: string, args: any) => {
      if (command === 'acp_test_endpoint_draft' && hold) {
        hold = false;
        await new Promise(resolve => { win.releaseProbe = resolve; });
      }
      return invoke(command, args);
    };
  });
  await probe.click();
  await expect(save).toBeDisabled();
  await url.fill('wss://edited.invalid/acp');
  await page.evaluate(() => (window as any).releaseProbe());
  await expect(save).toBeEnabled();
  await expect(outcome).toHaveCount(0);
  await page.evaluate(() => {
    (window as any).__acpTest.endpointTest = { ok: false, error: 'TLS', certificate: 'hostname' };
  });
  await probe.click();
  await expect(outcome).toContainText('证书与主机名不匹配');
  await expect(outcome).toBeInViewport({ ratio: 1 });
  await url.fill('wss://new.invalid/acp');
  await expect(outcome).toHaveCount(0);
  await url.press('Control+s');
  await expect(outcome).toContainText('测试保存失败');
  await expect(save).toBeInViewport({ ratio: 1 });
  await expect(url).toHaveValue('wss://new.invalid/acp');
  await page.evaluate(() => { (window as any).__acpTest.failEndpointSave = null; });
  await save.click();
  const row = panel.locator('[data-endpoint-id]');
  await expect(row).toContainText('new.invalid');
  await expect(row).not.toContainText('connection-');
  await row.getByRole('button', { name: '编辑端点 Demo' }).click();
  await url.fill('wss://other.invalid/acp');
  await probe.click();
  await expect(page.getByText('将已有凭据用于新地址？')).toBeVisible();
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => (window as any).__acpTest.endpointDraftTests.length)).toBe(2);
});

test('SSH credential failures retry explicitly, changes require review and an old probe cannot replace an edit', async ({ page }) => {
  await installAcpMock(page, { conversations: [], remoteHost: true });
  await page.addInitScript(() => {
    const win = window as any;
    const ipc = win.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    win.probes = 0;
    win.loginWrites = [];
    win.locked = true;
    ipc.invoke = async (cmd: string, args: any) => {
      if (cmd === 'list_remote_saved_passwords') {
        if (win.locked) throw new Error('locked');
        return ['ssh-fixture'];
      }
      if (cmd === 'list_remote_targets') {
        const hosts = await invoke(cmd, args);
        return [{ ...hosts[0], authMethod: 'password', enabled: false }];
      }
      if (cmd === 'test_remote_target') {
        win.probes++;
        await new Promise(resolve => { win.finish = resolve; });
        return { reachable: true, system: 'stale-reply' };
      }
      if (cmd === 'save_remote_target') {
        win.loginWrites.push(args.target);
        if (win.loginWrites.length === 1) throw { message: '示例写入失败' };
        return { ...args.target, updatedAt: 2 };
      }
      return invoke(cmd, args);
    };
  });
  await openSettings(page);
  const panel = page.locator('#remote-ssh-settings');
  await panel.locator('[data-host-action=edit]').first().click();
  const form = panel.getByRole('form');
  await expect(form.getByRole('alert')).toContainText('无法读取密码保存状态');
  await page.evaluate(() => { (window as any).locked = false; });
  await form.getByRole('button', { name: '重试' }).click();
  await expect(form.locator('input[type=password]')).toHaveAttribute('placeholder', /已保存/);
  const field = form.getByLabel('主机地址');
  await field.selectText();
  await field.evaluate(input => {
    const data = new DataTransfer();
    data.setData('text/plain', 'demo@[2001:db8::4]:3022');
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(form.getByLabel('端口')).toHaveValue('3022');
  await expect(form.getByLabel('用户名')).toHaveValue('demo');
  await expect(field).toHaveValue('2001:db8::4');
  await form.getByRole('button', { name: '测试连接' }).click();
  const consent = page.getByRole('dialog', { name: '在新目标上使用已保存的密码？' });
  await expect(consent).toContainText('demo@[2001:db8::4]:3022');
  expect(await page.evaluate(() => (window as any).probes)).toBe(0);
  await consent.getByRole('button', { name: '测试连接' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).probes)).toBe(1);
  await field.fill('different.invalid');
  await page.evaluate(() => (window as any).finish());
  await expect(form.getByRole('button', { name: '测试连接' })).toBeEnabled();
  await expect(form).not.toContainText('stale-reply');
  await form.getByRole('radio', { name: 'SSH 密钥' }).click();
  const save = form.getByRole('button', { name: '保存', exact: true });
  await save.click();
  await expect(page.getByText('改用 SSH 密钥登录？')).toBeVisible();
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => (window as any).loginWrites)).toHaveLength(0);
  const accept = page.getByRole('button', { name: '改用密钥并移除密码' });
  await save.click();
  await accept.click();
  await expect(form.getByText(/示例写入失败/)).toBeInViewport({ ratio: 1 });
  await save.click();
  await accept.click();
  await expect(form).toHaveCount(0);
  const writes = await page.evaluate(() => (window as any).loginWrites);
  expect(writes[0]).toMatchObject({ id: 'ssh-fixture', user: 'demo', host: 'different.invalid', enabled: false, authMethod: 'key' });
  expect(writes[1]).toEqual(writes[0]);
});
