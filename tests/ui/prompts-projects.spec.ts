import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installWorkspaceFixtures } from '../../scripts/capture-workspace-fixtures.mjs';
import { installPromptFixtureBridge, installRichPromptFixtures } from '../../scripts/capture-prompt-fixtures.mjs';
import { stageMenuAction } from './stageMenu';

async function install(page: Page, remote = false, { theme = 'light', language = 'zh' } = {}) {
  await page.addInitScript(({ remote, theme, language }) => {
    const handlers: Record<string, number> = {}; const callbacks: Array<(value: unknown) => void> = [];
    if (remote) localStorage.setItem('cliora:remote-target', 'remote-a');
    const target = { id: 'remote-a', name: 'Fixture host', host: 'fixture.invalid', user: 'fixture', port: 22, enabled: true, authMethod: 'key', identityFile: null, sshConfig: null, defaultPath: '/srv', createdAt: 1, updatedAt: 1 };
    const sessions = [{ id: 's-a', toolId: 'codex', projectId: null, directory: '/work/commerce/team-0/api', running: true, mode: 'normal', exitCode: null }, { id: 's-b', toolId: 'codex', projectId: null, directory: '/work/payments/api', running: true, mode: 'normal', exitCode: null }];
    const calls: Array<{ command: string; args: unknown }> = [];
    Object.assign(window, { isTauri: true, __promptBaseCalls: calls, __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} }, __TAURI_INTERNALS__: {
      transformCallback: (callback: (value: unknown) => void) => { callbacks.push(callback); return callbacks.length - 1; },
      invoke: async (command: string, args: Record<string, any> = {}) => {
        calls.push({ command, args });
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme, language, remote_ssh_enabled: remote }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: 'terminal', interfaceFormats: [], nativeConfig: { state: 'supported', reason: '' }, launch: { state: 'supported', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'get_launch_settings' || command === 'set_preferred_terminal') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], worktreeLaunch: 'direct' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'list_remote_targets') return remote ? [target] : [];
        if (command === 'list_workbench_sessions') return remote ? [] : sessions;
        if (command === 'replay_workbench_session') return btoa('ready\r\n');
        if (command === 'plugin:event|listen') { handlers[args.event] = args.handler; return args.handler; }
        if (command === 'plugin:event|unlisten') return null;
        if (command === 'get_registered_tool_workspace') return { profiles: [], snapshots: [], recoveryNeeded: [], common: null, customPath: null, probe: { selectedPath: '/fixture/codex', installations: [{ path: '/fixture/codex', version: '0.160.0', status: 'available' }], nativeFiles: [], interfaceFormats: [], providerPresets: [], dependencies: [], nativeWrites: { state: 'supported', reason: '' }, installUrl: '', upgradeHint: '' } };
        if (command.startsWith('list_')) return [];
        return null;
      },
    } });
  }, { remote, theme, language });
  await page.addInitScript(installWorkspaceFixtures);
  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(installRichPromptFixtures);
  await page.goto('/');
  await page.evaluate(() => { (window as any).__workspaceFixture.contexts = [{ sessionId: 's-a', workspaceId: 'workspace-commerce', repositoryId: 'repo-0', hostId: 'local', directory: '/work/commerce/team-0/api' }, { sessionId: 's-b', workspaceId: 'workspace-payments', repositoryId: 'pay-api', hostId: 'local', directory: '/work/payments/api' }]; });
}
async function library(page: Page) { await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click(); return page.locator('[data-prompt-library]'); }
async function composer(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.locator('[data-session-id="s-a"]').click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await stageMenuAction(page, /^快捷输入/);
  return stage.getByRole('region', { name: '多行输入与提示词投递' });
}

test('full-body prompt search is paged, scope-aware, and inserts without sending or replacing drafts', async ({ page }) => {
  await install(page);
  const pane = await composer(page); const draft = pane.getByRole('textbox'); await draft.fill('已有草稿');
  await pane.getByRole('button', { name: '查找提示词', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '查找提示词' });
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('项目 B 发布');
  await expect(picker.getByText('没有匹配的提示词', { exact: true })).toBeVisible();
  await picker.getByRole('radio', { name: '全部提示词', exact: true }).click();
  await picker.getByRole('button', { name: '项目 B 发布', exact: true }).click();
  await expect(picker).toContainText('支付系统');
  await expect(picker.locator('pre')).toHaveText('B-only-secret-scope');
  await picker.getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(draft).toHaveValue('已有草稿\nB-only-secret-scope');
  expect(await page.evaluate(() => (window as any).__promptBaseCalls.filter((call: any) => call.command === 'write_workbench_session').length)).toBe(0);
  await pane.getByRole('button', { name: '查找提示词', exact: true }).click();
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('全文后段命中-119');
  const match = picker.getByRole('button', { name: '模板 119', exact: true });
  await expect(match).toBeEnabled();
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).press('ArrowDown');
  await expect(match).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(picker.locator('pre')).toContainText('全文后段命中-119');
  await page.keyboard.press('Control+Enter');
  await expect(draft).toHaveValue(/^已有草稿\nB-only-secret-scope\n[\s\S]*全文后段命中-119/);
  expect(await page.evaluate(() => (window as any).__promptBaseCalls.filter((call: any) => call.command === 'write_workbench_session').length)).toBe(0);
});

test('keyboard search opens the matching passage and keeps the reader in sync across widths', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 540 });
  await install(page);
  await page.evaluate(() => {
    const fixture = (window as any).__promptFixture;
    fixture.documents.local[0].body = ['正文段落\n'.repeat(120), '打开这里', '第二段\n'.repeat(120), '打开这里'].join('\n');
  });
  const panel = await library(page);
  const search = panel.locator('input[data-page-search]');
  const detail = panel.locator('[data-library-detail-body]');
  const row = panel.getByRole('button', { name: '通用审查', exact: true });
  await search.fill('打开这里');
  await search.press('ArrowDown');
  await expect(row).toBeFocused();
  // The content arrives while the detail is hidden on this narrow screen.
  await expect(detail.locator('mark')).toHaveCount(2);
  await row.press('ArrowRight');
  await expect(detail).toBeFocused();
  await expect(detail.locator('mark').first()).toBeInViewport();
  await page.keyboard.press('F3');
  await expect(detail.locator('mark').last()).toHaveAttribute('data-current', 'true');
  await expect(detail.locator('mark').last()).toBeInViewport();
  await page.keyboard.press('Shift+F3');
  await expect(detail.locator('mark').first()).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(row).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(search).toBeFocused();
  await search.fill('全文后段命中-119');
  await search.press('Enter');
  await expect(detail).toBeFocused();
  await expect(detail.locator('mark[data-current]')).toHaveText('全文后段命中-119');
  await page.keyboard.press('Control+f');
  await expect(search).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 900 });
  await search.fill('模板');
  await search.press('ArrowUp');
  await expect(panel.locator('li[data-library-id] [data-list-row] > button').last()).toBeFocused();
  await page.keyboard.press('Home');
  await expect(panel.locator('li[data-library-id] [data-list-row] > button').first()).toBeFocused();
  await expect(panel.locator('[data-card-title] mark').first()).toHaveText('模板');
});

test('batch import previews multiline files and retries only unfinished entries', async ({ page }) => {
  await install(page); const panel = await library(page);
  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('menuitem', { name: '批量导入', exact: true }).click();
  const input = page.getByRole('dialog', { name: '导入提示词' });
  await input.getByLabel('JSON 内容').fill(JSON.stringify([{ title: 'first', body: 'one\ntwo' }, { title: 'broken', body: 'preserved' }]));
  await page.evaluate(() => { (window as any).__promptFixture.failTitle = 'broken'; });
  await input.getByRole('button', { name: '预览导入' }).click();
  const preview = page.getByRole('dialog', { name: '确认导入内容' });
  await expect(preview.getByLabel('正文')).toHaveValue('one\ntwo');
  await preview.getByRole('button', { name: '保存所选 2 条' }).click();
  await expect(preview.getByRole('status').filter({ hasText: '已保存' })).toHaveCount(1);
  await expect(preview.getByRole('status').filter({ hasText: '失败' })).toHaveCount(1);
  await page.evaluate(() => { (window as any).__promptFixture.failTitle = ''; });
  await preview.getByRole('button', { name: '重试未完成条目' }).click();
  await expect(preview.getByRole('status').filter({ hasText: '已保存' })).toHaveCount(2);
  expect(await page.evaluate(() => (window as any).__promptFixture.documents.local.filter((item: any) => ['first', 'broken'].includes(item.title)).length)).toBe(2);
  await preview.getByRole('button', { name: '关闭', exact: true }).click();
  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('menuitem', { name: '批量导入', exact: true }).click();
  await input.getByLabel('JSON 内容').fill('[{"title":"cancelled","body":"not saved"}]');
  await input.getByRole('button', { name: '预览导入' }).click();
  await preview.getByRole('button', { name: '关闭', exact: true }).click();
  expect(await page.evaluate(() => (window as any).__promptFixture.documents.local.some((item: any) => item.title === 'cancelled'))).toBe(false);
});

/** Prompt calls fail on demand: a plain error, a remote-agent error, or only the usage record. */
async function breakPrompts(page: Page) {
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__; const original = internals.invoke;
    (window as any).__break = '';
    internals.invoke = async (command: string, args: unknown) => {
      const mode = (window as any).__break;
      if (mode === 'usage' && command === 'record_prompt_usage') throw { message: 'fixture: usage not saved' };
      if (mode === 'read' && command === 'get_prompt') throw { message: 'fixture: the prompt source on this host is unavailable, check the connection and permissions' };
      if (mode === 'agent' && command === 'get_prompt') throw { code: 'remote_agent_download_failed', message: 'agent download failed', remote: { code: 'remote_agent_download_failed', stage: 'agent_download_failed', reason: 'agent_download_failed', message: 'agent download failed', action: 'Retry the download or import a local agent.', agentTarget: 'x86_64-unknown-linux-musl', releaseUrl: 'https://example.invalid/releases', outcome: 'failed', retryable: true } };
      return original(command, args);
    };
  });
}

test('a wide library shows the whole prompt, keeps secret references as placeholders, and recovers a failed read', async ({ page }) => {
  await install(page);
  const reference = '{{cliora-secret:00000000-0000-4000-8000-000000000001}}';
  await page.evaluate((reference) => {
    const doc = (id: string, title: string, body: string) => ({ id, title, body, scope: { kind: 'global' }, tags: ['example'], version: 1, updatedAt: 1, legacyProjectId: null });
    (window as any).__promptFixture.documents.local = [
      doc('wide-a', '示例提示词 A', 'A 的正文'),
      doc('wide-b', '示例提示词 B', `${'很长的说明。'.repeat(60)}\n使用 ${reference} 登录示例服务\n最后一行`),
    ];
  }, reference);
  await breakPrompts(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = await library(page);
  const detail = panel.locator('[data-library-detail]');
  await expect(detail).toContainText('A 的正文');

  await panel.getByRole('button', { name: '示例提示词 B', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(detail.locator('pre')).toContainText('最后一行');
  await expect(detail.locator('pre')).toContainText(`使用 ${reference} 登录示例服务`);
  // Showing the detail reads the prompt only; nothing asks for a secret.
  const secretCalls = await page.evaluate(() => (window as any).__promptBaseCalls.map((call: any) => call.command).filter((command: string) => command.includes('secret')));
  expect(secretCalls).toEqual([]);

  // A read that fails keeps the preview, says so and retries in place.
  await page.evaluate(() => { (window as any).__break = 'read'; });
  await panel.getByRole('button', { name: '示例提示词 A', exact: true }).click();
  const failed = detail.getByRole('alert');
  await expect(failed).toContainText('无法读取正文');
  await expect(detail.locator('pre')).toHaveText('A 的正文');
  await page.evaluate(() => { (window as any).__break = ''; });
  await failed.getByRole('button', { name: '重试读取', exact: true }).click();
  await expect(failed).toHaveCount(0);
  await expect(detail.locator('pre')).toHaveText('A 的正文');

  // The row keeps its batch checkbox and its menu carries the other actions.
  await panel.getByRole('checkbox', { name: /示例提示词 A/ }).check();
  await expect(panel.getByRole('toolbar', { name: '批量归类' })).toBeVisible();
  await panel.getByRole('list').getByRole('button', { name: '更多操作' }).first().click();
  await expect(page.getByRole('menuitem')).toHaveCount(6);
});
