import { expect, test } from './sharedPage';
import { installConfigurationWorkspace } from './configuration-workspace-fixture';

test('terminal settings recover in place and show what will change before writing the custom program', async ({ page }) => {
  await installConfigurationWorkspace(page);
  await page.addInitScript(() => {
    const win = window as any;
    const ipc = win.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    win.savedCommands = [];
    win.loadFailure = true;
    const settings = { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }] };
    ipc.invoke = (command: string, args: any) => {
      if (command === 'get_launch_settings') {
        return win.loadFailure ? Promise.reject({ message: '启动设置暂时不可用' }) : Promise.resolve(settings);
      }
      if (command === 'set_custom_terminal') {
        win.savedCommands.push(args);
        if (win.savedCommands.length === 1) return Promise.reject({ message: '终端程序不存在' });
        return Promise.resolve({ ...settings, selected: 'custom', custom: args });
      }
      return invoke(command, args);
    };
  });
  await page.setViewportSize({ width: 720, height: 480 });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '设置' });
  await modal.getByRole('tab', { name: '终端与启动', exact: true }).click();
  const group = modal.locator('#settings-terminal');
  await expect(group).toContainText('启动设置暂时不可用');
  await page.evaluate(() => { (window as any).loadFailure = false; });
  await group.getByRole('button', { name: '重新读取' }).click();
  const type = group.getByRole('button', { name: '启动终端', exact: true });
  await expect(type).toHaveText(/工作台/);
  await type.click();
  await modal.locator('[role=option][data-value=custom]').click();
  await expect(group).toContainText('尚未应用');
  const program = group.getByLabel('终端程序', { exact: true });
  const args = group.getByLabel('终端参数', { exact: true });
  const save = group.getByRole('button', { name: '使用这个命令' });
  const writes = () => page.evaluate(() => (window as any).savedCommands);
  await program.fill('/example/terminal');
  await args.fill('{script}\n{script}');
  await expect(save).toBeDisabled();
  await expect(group.getByRole('alert')).toContainText('只保留一行');
  await args.fill('--option');
  await args.press('Control+s');
  await expect(args).toHaveAttribute('aria-invalid', 'true');
  await group.getByRole('button', { name: '添加 {script}' }).click();
  await expect(args).toHaveValue('--option\n{script}');
  expect(await writes()).toEqual([]);
  await save.click();
  await expect(group.getByRole('alert')).toContainText('终端程序不存在');
  await expect(args).toHaveValue('--option\n{script}');
  await program.fill('/example/second');
  await program.press('Control+s');
  await expect(group.getByRole('alert')).toHaveCount(0);
  await expect(group).not.toContainText('尚未应用');
  await expect(save).toBeDisabled();
  expect(await writes()).toEqual([
    { program: '/example/terminal', args: ['--option', '{script}'] },
    { program: '/example/second', args: ['--option', '{script}'] },
  ]);
  await args.fill('new');
  await group.getByRole('button', { name: '取消', exact: true }).click();
  await expect(args).toHaveValue('--option\n{script}');
  expect(await writes()).toHaveLength(2);
});

test('a compact terminal preview follows changes to color, font, line spacing and cursor', async ({ page }) => {
  await installConfigurationWorkspace(page);
  await page.setViewportSize({ width: 790, height: 480 });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '设置' });
  await modal.getByRole('tab', { name: '终端与启动', exact: true }).click();
  const section = modal.locator('#settings-terminal-display');
  const preview = section.locator('[data-terminal-preview]');
  const color = (value: string) => section.getByRole('radio', { name: value, exact: true }).click();
  await color('深色终端');
  await expect(preview).toHaveAttribute('data-terminal-preview', 'dark');
  const dark = await preview.evaluate(node => getComputedStyle(node).backgroundColor);
  await color('浅色终端');
  await expect(preview).not.toHaveCSS('background-color', dark);
  await color('跟随应用');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await expect(preview).toHaveCSS('background-color', dark);
  await color('宽松');
  for (let n = 0; n < 6; n++) await section.getByRole('button', { name: '增大终端字号' }).click();
  await expect(preview).toHaveCSS('font-size', '20px');
  await expect(preview).toHaveCSS('line-height', '30px');
  await expect(preview.locator('[data-blink]')).toHaveCount(1);
  await section.getByRole('switch', { name: '光标闪烁' }).click();
  await expect(preview.locator('[data-blink]')).toHaveCount(0);
  await expect(preview).toBeInViewport({ ratio: 0.98 });
  expect(await preview.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
});
