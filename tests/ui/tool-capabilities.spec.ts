import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { openCli } from './cli-switcher';

async function setup(page: Page, selectedVersion = "") {
  await page.addInitScript((version) => {
    const full = { accounts: true, mcp: true, skills: true, agents: true, plugins: true, projectPlugins: false };
    const none = { accounts: false, mcp: false, skills: false, agents: false, plugins: false, projectPlugins: false };
    const state = { calls: [] as Array<{ command: string; args: any }> };
    Object.assign(window, { isTauri: true, capabilitiesHarness: state, __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
      state.calls.push({ command, args });
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['supported', 'unsupported'], theme: 'system' }, tools: [{ id: 'supported', name: 'Supported CLI' }, { id: 'unsupported', name: 'Unsupported CLI' }] };
      if (command === 'list_cli_adapters') return { registered: [{ id: 'supported', name: 'Supported CLI', interfaceFormats: ['openai_responses'], management: full,
        agentLaunchAvailable: true, agentLaunchRange: ['1.5', '2.0'], projectModelOverride: true,
        projectModelOverrideSince: '1.5', projectModelOverrideBefore: '2.0',
        acp: { state: 'unverified', evidence: 'handshake', reason: 'fixture handshake',
          entry: { versionRange: ['1.5', '2.0'], versionRangeReason: '需 1.5 或更高版本' } } }, { id: 'unsupported', name: 'Unsupported CLI', interfaceFormats: ['openai_responses'], management: none }], managedIds: ['supported', 'unsupported'], preservedUnknown: [] };
      if (command === 'list_projects') return [{ id: 'project', name: '测试项目', path: '/fixture/project', available: true, selectedProfiles: {}, appliedProfiles: {} }];
      // Each scope answers with its own saved profile so a stale row would be visible.
      const scope = args.scope === 'project' ? 'project' : 'global';
      if (command === 'get_registered_tool_workspace') return { probe: { tool: args.toolId, selectedPath: '/fixture/cli', installations: version ? [{ path: '/fixture/cli', status: 'available', source: 'fixture', version }] : [], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [], dependencies: [] }, profiles: [{ id: `${scope}-config`, tool: args.toolId, name: scope === 'project' ? '项目配置项' : '全局配置项', version: 1, revision: `${scope}-1`, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: null }], binding: null, common: null, snapshots: [], recoveryNeeded: [], customPath: null };
      if (command === 'discover_native_logins') return {
        toolId: args.toolId, nativeQuotaAvailable: true, checkedAt: 1782000000,
        logins: [{ state: 'signed_in', authKind: 'oauth', provider: 'Mock', detail: 'Native login', identity: { subject: (window as any).nativeSubject ?? 'one', email: null, plan: null, source: 'fixture' }, managedAccountId: null }],
        nativeQuota: args.includeQuota ? [{ label: 'Daily', remaining: 0.625, resetAt: 1782100000000 }] : undefined,
      };
      if (command === 'account_capabilities') return [{ toolId: 'supported', managedLogin: true, methods: ['browser'], reason: 'fixture' }];
      if (command === 'scan_native_plugins') return { target: args.target, capability: { version: '1.0.0', sources: 'package', actions: ['install'], project: false, detail: '' }, entries: [], baseline: 'fixture', detail: '' };
      if (['list_accounts', 'list_usage_queries', 'list_usage_cache', 'usage_presets'].includes(command)) return [];
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command.startsWith('plugin:event|')) return 1;
      return null;
    } } });
  }, selectedVersion);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
}

test('unsupported management tabs are hidden and switching tools leaves no unsupported scan', async ({ page }) => {
  await setup(page);
  await page.getByRole('tab', { name: '插件', exact: true }).click();
  await expect(page.getByLabel('原生插件管理')).toBeVisible();
  await openCli(page, 'Unsupported CLI');
  for (const name of ['账号', 'MCP', 'Skill', 'Agents', '插件']) await expect(page.getByRole('tab', { name, exact: true })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '配置', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByLabel('原生插件管理')).toHaveCount(0);
  const unsupportedCalls = await page.evaluate(() => (window as any).capabilitiesHarness.calls.filter((call: any) => call.args?.target?.toolId === 'unsupported'));
  expect(unsupportedCalls).toEqual([]);
});

test('a scope switch replaces the context, the list, the capabilities and the read target without leftovers', async ({ page }) => {
  await setup(page);
  const scopeButton = page.getByRole('button', { name: '配置范围' });
  const items = page.getByRole('list', { name: '配置项' });
  await expect(page.locator('[data-tools-page]')).toHaveAttribute('data-host-target', 'local');
  await expect(page.getByRole('tab', { name: '配置', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(scopeButton).toContainText('全局配置');
  await expect(items.getByRole('listitem')).toHaveCount(1);
  await expect(items).toContainText('全局配置项');

  // Plugins are managed globally only: the open tab gives way to 配置 in the project.
  const plugins = page.getByRole('tab', { name: '插件', exact: true });
  await plugins.click();
  await expect(page.getByLabel('原生插件管理')).toBeVisible();
  await scopeButton.click();
  await page.getByRole('option', { name: '测试项目' }).click();
  await expect(scopeButton).toContainText('测试项目');
  await expect(items).toContainText('项目配置项');
  await expect(items).not.toContainText('全局配置项');
  await expect(plugins).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '配置', exact: true })).toHaveAttribute('aria-selected', 'true');
  const scoped = await page.evaluate(() => (window as any).capabilitiesHarness.calls.filter((call: any) => call.command === 'get_registered_tool_workspace' && call.args?.scope === 'project'));
  expect(scoped.length).toBeGreaterThan(0);
  expect(scoped.every((call: any) => call.args.projectPath === '/fixture/project')).toBe(true);

  await scopeButton.click();
  await page.getByRole('option', { name: '全局配置' }).click();
  await expect(scopeButton).toContainText('全局配置');
  await expect(items).toContainText('全局配置项');
  await expect(items).not.toContainText('项目配置项');
  await expect(plugins).toBeVisible();
});

test('capability tabs follow the keyboard and never land on a hidden capability', async ({ page }) => {
  await setup(page);
  const account = page.getByRole('tab', { name: '账号', exact: true });
  const config = page.getByRole('tab', { name: '配置', exact: true });
  await config.focus();
  await page.keyboard.press('ArrowRight');
  await expect(account).toHaveAttribute('aria-selected', 'true');
  await expect(account).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(config).toHaveAttribute('aria-selected', 'true');

  await openCli(page, 'Unsupported CLI');
  await config.focus();
  await page.keyboard.press('ArrowRight');
  // 配置 is the only capability here, so the move stays on it instead of selecting a hidden tab.
  await expect(config).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab')).toHaveCount(1);
});

/** Without a problem the diagnostics are the last line of the installation rows. */
async function openDiagnostics(page: Page) {
  const rows = page.getByRole('button', { name: '安装与更新', exact: true });
  if (await rows.getAttribute('aria-expanded') === 'false' && !await page.getByRole('button', { name: '工具诊断' }).isVisible()) await rows.click();
  await page.getByRole('button', { name: '工具诊断' }).click();
}

test('tool diagnostics opens the right account and only reads live quota on request', async ({ page }) => {
  await setup(page);
  await openDiagnostics(page);
  const dialog = page.getByRole('dialog', { name: '工具诊断' });
  await expect(dialog).toContainText('配置来源');
  await dialog.getByRole('button', { name: '检查账号' }).click();
  const quota = page.getByRole('button', { name: '查询额度' });
  await expect(quota).toBeVisible();
  await expect(page.getByText('剩余 62.5%')).toHaveCount(0);
  await quota.click();
  await expect(page.getByText('剩余 62.5%')).toBeVisible();
  expect(await page.evaluate(() => (window as any).capabilitiesHarness.calls.filter(
    (item: any) => item.command === 'discover_native_logins' && item.args.includeQuota,
  ))).toHaveLength(1);
  await openCli(page, 'Unsupported CLI');
  await expect(quota).toHaveCount(0);
  await openDiagnostics(page);
  await expect(dialog.getByRole('button', { name: '检查账号' })).toHaveCount(0);
});

test('the quota of one account is not shown under another that signed in since', async ({ page }) => {
  await setup(page);
  await page.getByRole('tab', { name: '账号', exact: true }).click();
  await page.getByRole('button', { name: '查询额度' }).click();
  await expect(page.getByText('剩余 62.5%')).toBeVisible();
  const again = page.getByRole('button', { name: '检查原生登录', exact: true });
  await again.click();
  await expect(page.locator('[data-native-login]')).toContainText('one');
  await expect(page.getByText('剩余 62.5%')).toBeVisible();
  await page.evaluate(() => { (window as any).nativeSubject = 'two'; });
  await again.click();
  await expect(page.locator('[data-native-login]')).toContainText('two');
  await expect(page.getByText('剩余 62.5%')).toHaveCount(0);
});

for (const version of ['1.3.1', '1.6.0']) {
  test('diagnostics separates recorded evidence from the selected version ' + version, async ({ page }) => {
    await setup(page, version);
    await openDiagnostics(page);
    const dialog = page.getByRole('dialog', { name: '工具诊断' });
    await expect(dialog).toContainText('适配记录 · fixture handshake');
    if (version === '1.3.1') {
      await expect(dialog).toContainText('需 1.5 或更高版本');
      await expect(dialog).not.toContainText('启动时选择 Agent');
      await expect(dialog).not.toContainText('项目模型');
    } else {
      await expect(dialog).toContainText('已握手，完整对话待验证');
      await expect(dialog).toContainText('启动时选择 Agent');
      await expect(dialog).toContainText('项目模型');
    }
  });
}
