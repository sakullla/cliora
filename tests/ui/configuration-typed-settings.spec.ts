import { expect, test } from './sharedPage';
import { installConfigurationWorkspace, setupConfigurationWorkspace } from './configuration-workspace-fixture';

async function openAntigravitySettings(page: import('@playwright/test').Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  await page.locator('[data-profile-id="existing"]').getByRole('button', { name: '修改', exact: true }).click();
  // Workspaces open in the quick level; the raw-text view and its tabs only
  // exist in the advanced level.
  await page.getByRole('dialog').getByRole('button', { name: '高级配置', exact: true }).click();
}

test('antigravity typed settings edit persists one key and keeps unknown fields', async ({ page }) => {
  await installConfigurationWorkspace(page, 'antigravity', true, false, ['antigravity'], true, true);
  await page.goto('/');
  await openAntigravitySettings(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('模型显示名', { exact: true })).toHaveValue('Gemini 4 Carbon (Medium)');
  await expect(dialog.getByLabel('信任的工作区', { exact: true })).toHaveValue('["/home/example/projects/alpha"]');
  // The typed editor is the dedicated form; the generic connection chain is absent.
  await expect(dialog.getByRole('button', { name: '连接与模型', exact: true })).toHaveCount(0);
  // Session-only choices live at launch; the editor only notes them and keeps
  // the raw JSON path for unsupported keys.
  await expect(dialog.getByRole('button', { name: '原生文本', exact: true })).toBeVisible();
  await expect(dialog.getByText('执行模式与推理强度是会话启动参数：在项目卡的启动选择器中选择，仅对当次启动生效，不会写入 settings.json。', { exact: true })).toBeVisible();

  await dialog.getByLabel('模型显示名', { exact: true }).fill('Gemini 4 Carbon (High)');
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => {
    const profile = (window as any).workspaceFixture.profiles.find((item: any) => item.id === 'existing');
    return JSON.parse(profile.files.settings);
  })).toMatchObject({
    model: 'Gemini 4 Carbon (High)',
    trustedWorkspaces: ['/home/example/projects/alpha'],
    futureNative: { keep: true },
  });

  // Reopening reads the saved value, not the previous projection.
  await openAntigravitySettings(page);
  await expect(page.getByRole('dialog').getByLabel('模型显示名', { exact: true })).toHaveValue('Gemini 4 Carbon (High)');
});

test('antigravity settings stop the typed form when the install is unverified', async ({ page }) => {
  await installConfigurationWorkspace(page, 'antigravity', true, false, ['antigravity'], true, true);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  await page.evaluate(() => { (window as any).configurationProtocol.typedSettings = false; });
  await page.locator('[data-profile-id="existing"]').getByRole('button', { name: '修改', exact: true }).click();
  const dialog = page.getByRole('dialog');
  // Unverified installs fall back to the raw view; the level chrome still
  // starts quick, so switch to advanced before reading the native text.
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  await expect(dialog.getByText('当前安装未核验为 agy 1.5，类型化设置字段已停用。请在“原生文本”中编辑 settings.json；不会重建未支持或未核验的键。', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('模型显示名', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('信任的工作区', { exact: true })).toHaveCount(0);
  // The raw view is the recovery path for unverified installs: open it and
  // confirm the native editor is reachable.
  await dialog.getByRole('button', { name: '原生文本', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: /配置草稿$/ }).first()).toBeVisible();
});

test('the editor keeps one navigation per level and an opaque pinned header', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.locator('[data-profile-id="existing"]').getByRole('button', { name: '修改', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const chain = dialog.getByRole('list', { name: '连接顺序' });
  const tabs = dialog.getByRole('navigation', { name: '配置内容', exact: true });
  // Quick: the step rail is the only navigation.
  await expect(chain).toBeVisible();
  await expect(dialog.getByRole('button', { name: '连接与模型', exact: true })).toBeHidden();
  // Advanced: the section tabs navigate; the numbered cards remain, the step rail is gone.
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  await expect(tabs).toBeVisible();
  await expect(chain).toHaveCount(0);
  await expect(dialog.locator('[data-config-step]').first()).toBeVisible();
  // The pinned header paints an opaque surface, so scrolled labels never show through it.
  const header = await tabs.evaluate(element => {
    const head = element.parentElement!;
    const style = getComputedStyle(head);
    const alpha = /rgba?\(([^)]+)\)/.exec(style.backgroundColor)?.[1].split(/[ ,/]+/).filter(Boolean)[3];
    return { position: style.position, alpha: alpha === undefined ? 1 : Number(alpha), backdrop: style.backdropFilter };
  });
  expect(header).toEqual({ position: 'sticky', alpha: 1, backdrop: 'none' });
});

test('a failure is shown once in the problems banner and the footer only summarises it', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.evaluate(() => { (window as any).configurationProtocol.applyFailure = '应用失败：原生文件被占用'; });
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '保存并使用', exact: true }).click();
  await expect(dialog.getByRole('alert').filter({ hasText: '应用失败：原生文件被占用' })).toBeVisible();
  await expect(dialog.getByText('应用失败：原生文件被占用', { exact: true })).toHaveCount(1);
  const status = dialog.locator('[data-config-context]');
  await expect(status).toHaveText('操作未完成 · 查看');
  await expect(status).toHaveAttribute('data-tone', 'error');
});

test('legacy model combobox fetches catalog inside the dropdown', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'grok');
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: '为此连接提供 API 密钥', exact: true }).click();
  const model = dialog.getByLabel('模型', { exact: true });
  await expect(model).toHaveAttribute('role', 'combobox');
  await model.click();
  await expect(dialog.getByRole('button', { name: '获取模型目录' })).toBeVisible();
  await dialog.getByRole('button', { name: '获取模型目录' }).click();
  await expect(dialog.getByRole('option', { name: 'new-1' })).toBeVisible();
  await dialog.getByRole('option', { name: 'new-1' }).click();
  await expect(model).toHaveValue('new-1');
  await model.click();
  await expect(dialog.getByRole('button', { name: '载入目录候选' })).toHaveCount(0);
});
