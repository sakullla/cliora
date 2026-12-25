import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installConfigurationProtocol, installConfigurationWorkspace, setupConfigurationWorkspace } from './configuration-workspace-fixture';

test('new configuration dialog has one save action', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      isTauri: true,
      __externalLinks: [] as string[],
      __failExternal: false,
      __TAURI_INTERNALS__: { invoke: async (command: string, args?: { url?: string }) => {
        if (command === 'open_external_url') {
          const state=window as unknown as {__externalLinks:string[];__failExternal:boolean};
          if (state.__failExternal) throw {message:'无法打开系统浏览器，请复制链接到浏览器打开'};
          state.__externalLinks.push(args!.url!);return null;
        }
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'], login: { hint: '登录' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available', source: 'npm_shim', detail: null }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [{ id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', interfaceFormat: 'openai_responses', sourceUrl: 'https://platform.openai.com' }], dependencies: [], installUrl: 'https://developers.openai.com/codex/cli', upgradeHint: '', installCommand: null, upgradeCommand: 'npm install -g @openai/codex@latest', nativeInstallCommand: null },
          profiles: [], common: null, binding: null, snapshots: [], recoveryNeeded: [], customPath: null,
        };
        // 版本查询成功且已是最新：这里不该出现“更新”入口；查询失败时的更新入口由 cli-maintenance 覆盖。
        if (command === 'cli_latest_version') return '1.0.0';
        return null;
      } },
    });
  });
  await installConfigurationProtocol(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await expect(page.getByRole('heading', { name: '工具' })).toBeVisible();
  await expect(page.getByText('安装与更新')).toBeVisible();
  const installSummary = page.getByRole('button', { name: '安装与更新', exact: true });
  await expect(installSummary).toHaveAttribute('aria-expanded', 'false');
  // The CLI name sits in the h2 beside the install summary, which keeps clear of it.
  const [nameBox, labelBox] = await Promise.all([page.locator('[data-workspace-chrome] h2 strong').boundingBox(), installSummary.getByText('安装与更新').boundingBox()]);
  expect(labelBox!.x - (nameBox!.x + nameBox!.width)).toBeGreaterThan(40);
  const summaryTop = (await installSummary.boundingBox())!.y;
  await page.getByText('安装与更新').click();
  const docs=page.getByRole('link', { name: '官方安装说明 ↗' });
  await expect(docs).toBeVisible();
  // Opening keeps the summary beside the CLI switcher; the body opens full width under both.
  expect((await installSummary.boundingBox())!.y).toBe(summaryTop);
  const [chrome, title, body] = await Promise.all([page.locator('[data-workspace-chrome]').boundingBox(), page.locator('[data-workspace-chrome] h2').boundingBox(), page.locator('[data-install-row="cli"] strong').first().boundingBox()]);
  expect(body!.y).toBeGreaterThan(title!.y + title!.height - 1);
  expect(body!.x - chrome!.x).toBeLessThan(40);
  await docs.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as {__externalLinks:string[]}).__externalLinks)).toEqual(['https://developers.openai.com/codex/cli']);
  expect(page.context().pages()).toHaveLength(1);
  await page.evaluate(() => { (window as unknown as {__failExternal:boolean}).__failExternal=true; });
  await docs.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert').filter({hasText:'无法打开系统浏览器'})).toBeVisible();

  await expect(page.locator('[data-install-row="cli"]').getByText('1.0.0', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '重新检测' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '安装原生' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '更新', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: '新建配置' })).toHaveCount(1);
  await expect(dialog.getByText('先填写名称')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '仅保存' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '保存并给这个工具使用' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeVisible();
  await expect(dialog.getByLabel('配置名称')).toBeVisible();
  await expect(dialog.getByRole('radio', { name: '使用 CLI 当前登录或凭据', exact: true })).toBeChecked();
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(dialog).toHaveCount(0);
});

test('install panel updates the active source and can switch to the native CLI', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      isTauri: true,
      __maintainCalls: [] as unknown[],
      __pathCalls: [] as unknown[],
      __TAURI_INTERNALS__: { invoke: async (command: string, args?: { action?: string; source?: string; path?: string }) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'] }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'cli_latest_version') return '0.200.0';
        if (command === 'maintain_registered_cli') { (window as unknown as { __maintainCalls: unknown[] }).__maintainCalls.push(args); return { output: 'installed', version: '0.200.0' }; }
        if (command === 'set_registered_custom_cli_path') { (window as unknown as { __pathCalls: unknown[] }).__pathCalls.push(args); return null; }
        if (command === 'get_registered_tool_workspace') return {
          probe: {
            selectedPath: 'C:/Users/me/AppData/Roaming/npm/codex.cmd',
            installations: [
              { path: 'C:/Users/me/AppData/Roaming/npm/codex.cmd', version: '0.159.3', source: 'npm_shim', status: 'available', detail: null },
              { path: 'C:/Users/me/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe', version: '0.160.0', source: 'native', status: 'available', detail: null },
            ],
            nativeFiles: [], nativeWrites: { state: 'supported', reason: '已确认 CLI 身份，原生配置可编辑' }, interfaceFormats: ['openai_responses'], providerPresets: [], dependencies: [{ name: 'Node.js', status: 'found', detail: 'npm 命令入口需要 Node.js', helpUrl: 'https://nodejs.org' }, { name: 'npm', status: 'missing', detail: '升级 npm 安装需要 npm', helpUrl: 'https://nodejs.org' }],
            installUrl: 'https://developers.openai.com/codex/cli', upgradeHint: '按官方文档更新 Codex CLI；使用原安装来源升级。', installCommand: null, upgradeCommand: 'npm install -g @openai/codex@latest', nativeInstallCommand: 'irm https://chatgpt.com/codex/install.ps1 | iex', npmInstallCommand: 'npm install -g @openai/codex',
          },
          profiles: [], common: null, binding: null, snapshots: [], recoveryNeeded: [], customPath: null,
        };
        return null;
      } },
    });
  });
  await installConfigurationProtocol(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await page.getByText('安装与更新').click();
  await expect(page.getByText('按官方文档更新')).toHaveCount(0);
  await expect(page.getByText('npm 命令入口需要 Node.js')).toHaveCount(0);
  await expect(page.getByText('os error 193')).toHaveCount(0);
  await expect(page.getByText('两份都在。选择栖点启动用的那一份。')).toBeVisible();
  await expect(page.getByRole('button', { name: '卸载 npm 版' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '安装原生' })).toHaveCount(0);
  await page.getByText('路径与其他安装方式').click();
  await expect(page.getByRole('textbox', { name: 'CLI 可执行文件路径' })).toBeVisible();
  await expect(page.getByText('npm 缺失')).toBeVisible();
  await expect(page.locator('[data-install-row="cli"]').getByText('0.200.0', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '安装原生' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重新检测' })).toHaveCount(0);
  await page.getByRole('button', { name: '更新 npm', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  await page.locator('[data-maintenance-inline]').getByRole('button', { name: /^(完成|关闭)$/ }).click();
  // Starting the update closed the rows; the other installation is still one click away.
  await page.getByText('安装与更新').click();
  await page.getByRole('button', { name: '使用', exact: true }).click();
  const maintain = await page.evaluate(() => (window as unknown as { __maintainCalls: Array<{ action: string; source: string | null }> }).__maintainCalls);
  const paths = await page.evaluate(() => (window as unknown as { __pathCalls: Array<{ path: string }> }).__pathCalls);
  expect(maintain).toEqual([{ toolId: 'codex', action: 'upgrade', source: 'npm_shim', version: '0.159.3' }]);
  expect(paths).toEqual([{ toolId: 'codex', path: 'C:/Users/me/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe' }]);
});

test('a missing CLI asks which install channel to use', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      isTauri: true,
      __maintainCalls: [] as unknown[],
      __TAURI_INTERNALS__: { invoke: async (command: string, args?: { action?: string; source?: string | null }) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'] }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'maintain_registered_cli') { (window as unknown as { __maintainCalls: unknown[] }).__maintainCalls.push(args); return { output: 'installed', version: '0.200.0' }; }
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '未发现可确认身份的 CLI' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: 'https://developers.openai.com/codex/cli', upgradeHint: '', installCommand: 'irm https://chatgpt.com/codex/install.ps1 | iex', upgradeCommand: null, nativeInstallCommand: 'irm https://chatgpt.com/codex/install.ps1 | iex', npmInstallCommand: 'npm install -g @openai/codex' },
          profiles: [], common: null, binding: null, snapshots: [], recoveryNeeded: [], customPath: null,
        };
        return null;
      } },
    });
  });
  await installConfigurationProtocol(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await expect(page.getByRole('button', { name: '安装', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '安装 npm', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '安装', exact: true }).click();
  const maintain = await page.evaluate(() => (window as unknown as { __maintainCalls: Array<{ action: string; source: string | null }> }).__maintainCalls);
  expect(maintain).toEqual([{ toolId: 'codex', action: 'install', source: 'npm_shim', version: null }]);
});

test('enabling a saved profile opens a comparison when the native file differs', async ({ page }) => {
  await page.addInitScript(() => {
    const saved = { id: 'saved-1', tool: 'codex', name: '新配置', version: 1, revision: '', inheritCommon: false, files: {}, suppressed: {}, connection: { providerId: 'my-provider', interfaceFormat: 'openai_responses', baseUrl: 'https://api.openai.com/v1', model: '', secretRef: null, authEnvVar: null }, nativeCredentials: {} };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'] }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: 'C:/codex.cmd', installations: [], nativeFiles: [{ role: 'config', path: 'C:/codex/config.toml', format: 'toml', writable: true, sensitive: false }], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [{ id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', interfaceFormat: 'openai_responses', sourceUrl: '' }], dependencies: [], installUrl: '', upgradeHint: '' },
          profiles: [saved], common: null, binding: null, snapshots: [], recoveryNeeded: [], customPath: null,
        };
        if (command === 'apply_registered_native_profile') throw '原生文件已有不同的字段值：config；请确认接管';
        if (command === 'compare_registered_application') return { profile: saved, common: null, files: [{ role: 'config', format: 'toml', current: 'model = "old"', proposed: { model: 'new' }, proposedText: 'model = "new"\n' }] };
        return null;
      } },
    });
  });
  await installConfigurationProtocol(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await page.locator('[data-profile-id="saved-1"]').getByRole('button', { name: '使用' }).click();
  const comparison = page.getByRole('dialog', { name: '比较当前文件与本次配置' });
  await expect(comparison).toBeVisible();
  const changed = comparison.getByRole('list', { name: '改了什么' });
  await expect(changed).toContainText('model');
  await expect(changed).toContainText('"old"');
  await expect(changed).toContainText('"new"');
  await expect(changed.getByText('当前文件', { exact: true })).toBeVisible();
  await expect(changed.getByText('本次内容', { exact: true })).toBeVisible();
  await expect(comparison.getByText('改了 1 处 · 删除 1 行，新增 1 行')).toBeVisible();
  await expect(comparison.locator('[data-kind="delete"]')).toContainText('model = "old"');
  await expect(comparison.locator('[data-kind="insert"]')).toContainText('model = "new"');
  await expect(comparison.getByText('model = "old"')).toBeVisible();
  await expect(comparison.getByText('model = "new"')).toBeVisible();
  await expect(comparison.locator('[data-banner="conflict"]')).toHaveCount(1);
  await expect(comparison.getByRole('button', { name: '保留当前文件' })).toHaveCount(1);
  await expect(comparison.getByRole('button', { name: '使用本次内容' })).toHaveCount(1);
  await expect(page.locator('[data-profile-id="saved-1"]').getByText('正在使用')).toHaveCount(0);
});

test('subscription profiles are grouped apart and quota is added from the row menu', async ({ page }) => {
  await page.addInitScript(() => {
    const connection = { providerId: 'p', interfaceFormat: 'openai_responses', baseUrl: 'https://api.example.test/v1', model: 'm', secretRef: null, authEnvVar: null };
    const profiles = [
      { id: 'plain', tool: 'codex', name: '普通配置', version: 1, revision: 'a', inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection },
      { id: 'plan', tool: 'codex', name: '套餐配置', version: 1, revision: 'b', inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection },
    ];
    const config = { schemaVersion: 1, label: '套餐查询', site: 'https://quota.example.test', identity: { profileId: 'plan', accountId: null, contextId: null, subject: 'plan', subjectId: null }, program: { kind: 'builtin', provider: 'glm', templateVersion: 1 }, parameters: {}, targets: [], enabled: true, refreshIntervalSeconds: 0 };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'] }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp' || command === 'list_usage_cache') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: 'C:/codex.cmd', installations: [], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' },
          profiles, binding: { scopeKey: 'global', tool: 'codex', profileId: 'plain', profileVersion: 1, managed: {} }, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
        };
        if (command === 'list_usage_queries') return [{ id: 'q1', version: 1, generation: 1, config, credentials: [] }];
        if (command === 'usage_presets') return [{ id: 'glm-cn', label: 'GLM', description: '套餐查询', config, credentials: [] }];
        return null;
      } },
    });
  });
  await installConfigurationProtocol(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  const subscription = page.locator('[data-group="subscription"]');
  await expect(subscription.getByText('订阅套餐', { exact: true })).toBeVisible();
  await expect(subscription.locator('[data-profile-id="plan"]')).toBeVisible();
  // The applied one stands alone at the top, before the groups.
  await expect(page.locator('[data-profile-id]').first()).toHaveAttribute('data-profile-id', 'plain');
  await expect(page.locator('[data-group="other"]')).toHaveCount(0);
  const plain = page.locator('[data-group="current"] [data-profile-id="plain"]');
  await expect(plain.getByRole('button', { name: '添加额度查询' })).toHaveCount(0);
  await plain.getByRole('button', { name: '普通配置 更多操作' }).click();
  await page.getByRole('menuitem', { name: '添加额度查询' }).click();
  await expect(page.getByRole('dialog', { name: '额度查询设置' })).toBeVisible();
});

test('a failed quota read is unknown usage, never zero usage', async ({ page }) => {
  await page.addInitScript(() => {
    const connection = { providerId: 'p', interfaceFormat: 'openai_responses', baseUrl: 'https://gateway.example.test/v1', model: 'm', secretRef: null, authEnvVar: null };
    const profile = { id: 'existing', tool: 'codex', name: '工作配置', version: 1, revision: 'a', inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection };
    const query = { id: 'q1', version: 1, generation: 1, credentials: [], config: { schemaVersion: 1, label: '套餐查询', site: 'https://quota.example.test', identity: { profileId: 'existing', accountId: null, contextId: null, subject: 'profile', subjectId: null }, program: { kind: 'builtin', provider: 'glm', templateVersion: 1 }, parameters: {}, targets: [], enabled: true, refreshIntervalSeconds: 0 } };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'] }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp' || command === 'list_usage_samples') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: 'C:/codex.cmd', installations: [], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' },
          profiles: [profile], binding: null, common: null, snapshots: [], recoveryNeeded: [], customPath: null,
        };
        if (command === 'list_usage_queries') return [query];
        if (command === 'ensure_profile_usage') return query;
        // The only attempt failed and produced no snapshot at all: there is no measured usage.
        if (command === 'list_usage_cache') return [{ queryId: 'q1', generation: 1, success: null, attemptedAt: '2026-11-15T08:00:00Z', errors: [{ message: '额度读取失败：网关超时' }], nextAllowedAt: 0, nextAutoAt: 0, failures: 1, authPaused: false, refreshing: false }];
        if (command === 'usage_presets') return [];
        return null;
      } },
    });
  });
  await installConfigurationProtocol(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  const quota = page.getByRole('region', { name: '套餐额度' });
  await expect(quota).toContainText('套餐查询');
  await expect(quota.getByText('尚无成功查询数据', { exact: true })).toBeVisible();
  await expect(quota.getByRole('alert')).toContainText('额度读取失败：网关超时');
  // No reading means no numbers: a failed read must not be rendered as 0% used.
  await expect(quota.locator('progress')).toHaveCount(0);
  await expect(quota.getByText(/已用|剩余|%/)).toHaveCount(0);
});

test('the profile row menu stays fully clickable past the card edge', async ({ page }) => {
  await page.addInitScript(() => {
    const connection = { providerId: 'p', interfaceFormat: 'openai_responses', baseUrl: 'https://gateway.example.test/v1', model: 'devin/swe-2', secretRef: null, authEnvVar: null };
    const profiles = [{ id: 'live', tool: 'codex', name: '新配置', version: 1, revision: 'a', inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection }];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'] }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_skill_recovery_issues' || command === 'scan_native_skills' || command === 'list_native_mcp' || command === 'list_usage_queries' || command === 'list_usage_cache') return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: 'C:/codex.cmd', installations: [], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' },
          profiles, binding: { scopeKey: 'global', tool: 'codex', profileId: 'live', profileVersion: 1, appliedProfileAvailable: true, appliedSummary: { authentication: { kind: 'native' }, providerId: null, baseUrl: null, model: null, contextId: null, profileVersion: 1, profileRevision: 'a' }, managed: {} }, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
        };
        if (command === 'usage_presets') return [];
        return null;
      } },
    });
  });
  await installConfigurationProtocol(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await page.getByRole('button', { name: '新配置 更多操作' }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: '复制配置' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '删除配置' })).toBeVisible();
  // The portal paints at its off-canvas fallback for one layout pass before placement; measure the placed menu.
  await expect.poll(() => menu.evaluate((node) => node.getBoundingClientRect().left)).toBeGreaterThan(0);
  const hit = await menu.evaluate((node) => {
    const menuRect = node.getBoundingClientRect();
    const list = document.querySelector('[aria-label="配置列表"]');
    const listRect = list?.getBoundingClientRect();
    const points = [
      [menuRect.left + menuRect.width / 2, menuRect.top + 8],
      [menuRect.left + menuRect.width / 2, menuRect.top + menuRect.height / 2],
      [menuRect.left + 12, menuRect.bottom - 8],
      [menuRect.right - 12, menuRect.bottom - 8],
    ];
    // The list board clips its corners, so the menu must live outside it (portaled) to stay whole.
    return {
      escapes: !!list && !!listRect && !list.contains(node),
      covered: points.some(([x, y]) => {
        const target = document.elementFromPoint(x, y);
        return !target || !node.contains(target);
      }),
    };
  });
  expect(hit.escapes).toBe(true);
  expect(hit.covered).toBe(false);
  await menu.getByRole('menuitem', { name: '复制配置' }).click();
  await expect(page.getByRole('dialog', { name: /^复制配置 · / })).toBeVisible();
});

test('the profile list searches by name, model and address, clears, and fits 1360/900/640', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript(() => {
    const fixture = (window as any).workspaceFixture;
    const base = fixture.profiles[0];
    fixture.profiles = Array.from({ length: 8 }, (_, index) => ({
      ...base,
      id: `p${index}`,
      name: index === 0 ? 'Plan A' : `配置 ${index}`,
      connection: {
        ...base.connection,
        model: index === 2 ? 'model-target' : `model-${index}`,
        baseUrl: index === 3 ? 'https://special.example.test/v1' : base.connection.baseUrl,
      },
    }));
    // No binding: every row is a saved profile, so only the search decides the list.
    fixture.binding = null;
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  const items = page.getByRole('list', { name: '配置项' });
  const search = page.getByLabel('搜索配置');
  await expect(items.getByRole('listitem')).toHaveCount(8);
  // Keyboard reaches the one search field of the page.
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await search.fill('model-target');
  await expect(items.getByRole('listitem')).toHaveCount(1);
  await expect(items.getByRole('listitem').first()).toContainText('配置 2');
  await search.fill('special.example');
  await expect(items.getByRole('listitem')).toHaveCount(1);
  await expect(items.getByRole('listitem').first()).toContainText('配置 3');
  await search.fill('配置 5');
  await expect(items.getByRole('listitem')).toHaveCount(1);
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(items.getByRole('listitem')).toHaveCount(8);
  await search.fill('没有这个配置');
  await expect(items.getByRole('listitem')).toHaveCount(0);
  await expect(page.getByText('没有匹配“没有这个配置”的配置。')).toBeVisible();
  await page.getByRole('button', { name: '清除搜索', exact: true }).click();
  await expect(items.getByRole('listitem')).toHaveCount(8);
  for (const width of [1360, 900, 640]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    const row = page.locator('[data-profile-id="p2"] [data-tools-row-actions]');
    const box = await row.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
  }
});

test('a project scope without a project asks for one instead of reporting a read failure', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript(() => {
    localStorage.setItem('cliora:workspace-context', JSON.stringify({ codex: { resource: 'config', scope: 'project', projectPath: '' } }));
    const previous = (window as any).__TAURI_INTERNALS__.invoke;
    (window as any).__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'plugin:dialog|open') return 'C:/work/demo';
      if (command === 'list_projects') return [{ id: 'demo', name: '示例项目', path: 'C:/work/demo', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
      return previous(command, args);
    };
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  const scopedReads = () => page.evaluate(() => (window as any).workspaceFixture.calls.filter((call: any) => call.command === 'get_registered_tool_workspace' && call.args?.scope === 'project'));
  await expect(page.getByText('先选择一个项目', { exact: true })).toBeVisible();
  await expect(page.getByText('配置读取失败', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重试读取配置', exact: true })).toHaveCount(0);
  await expect(page.locator('[data-tools-board]')).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '配置', exact: true })).toHaveAttribute('aria-selected', 'true');
  expect(await scopedReads()).toEqual([]);
  await page.getByRole('button', { name: '选择项目目录', exact: true }).click();
  await expect(page.getByRole('button', { name: '配置范围' })).toContainText('示例项目');
  await expect(page.getByRole('list', { name: '配置项' })).toBeVisible();
  const reads = await scopedReads();
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every((call: any) => call.args.projectPath === 'C:/work/demo')).toBe(true);
});

test('a remote read in progress shows a wait state instead of another context', async ({ page }) => {
  await page.addInitScript(() => {
    const host = { id: 'host-remote', name: '远程主机', host: '203.0.113.10', port: 22, user: 'root', authMethod: 'key', identityFile: '', sshConfig: null, defaultPath: '/src/app', enabled: true, createdAt: 1, updatedAt: 1 };
    localStorage.setItem('cliora:remote-target', host.id);
    const profile = { id: 'remote-profile', tool: 'claude_code', name: '远程配置', version: 1, revision: 'rev', inheritCommon: false, files: { settings: '{}' }, suppressed: {}, nativeCredentials: {}, connection: null };
    Object.assign(window, {
      releaseRemoteStore: null as (() => void) | null,
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['claude_code'], theme: 'light', remote_ssh_enabled: true }, tools: [{ id: 'claude_code', name: 'Claude Code' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'claude_code', name: 'Claude Code', interfaceFormats: ['anthropic_messages'], management: { accounts: true, mcp: true, skills: true, agents: true, plugins: true, projectPlugins: true }, remoteNativeFiles: [{ role: 'settings', relative: '.claude/settings.json', format: 'json', scope: 'global' }] }], managedIds: ['claude_code'], preservedUnknown: [] };
          if (command === 'list_remote_targets') return [host];
          if (command === 'probe_remote_cli') return { targetId: host.id, toolId: 'claude_code', executable: 'claude', installed: true, version: '2.1.314', detail: null };
          if (command === 'get_remote_tool_store') { await new Promise<void>(resolve => { (window as any).releaseRemoteStore = resolve; }); return { profiles: [profile], common: null, currentFiles: { settings: '{}' } }; }
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (['list_remote_projects', 'list_projects', 'list_accounts', 'list_usage_queries', 'list_usage_cache', 'usage_presets', 'list_usage_samples'].includes(command)) return [];
          if (command.startsWith('plugin:event|')) return 1;
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await expect(page.locator('.sidebar-host').getByRole('button', { name: '运行位置：远程主机' })).toBeVisible();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  // While the host answers, the page states what it is waiting for and never reuses local content.
  const waiting = page.getByRole('status').filter({ hasText: '正在从远程主机读取配置' });
  await expect(waiting).toBeVisible();
  await expect(page.getByText('配置读取失败', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重试读取配置', exact: true })).toHaveCount(0);
  await expect(page.locator('[data-tools-board]')).toHaveCount(0);
  await page.evaluate(() => (window as any).releaseRemoteStore?.());
  await expect(page.getByRole('list', { name: '配置项' })).toContainText('远程配置');
  await expect(page.locator('[data-tools-page]')).toHaveAttribute('data-host-target', 'host-remote');
});

for (const theme of ['light'] as const) {
  test(`configuration search stays reachable after deletion reduces the list below its threshold (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await installConfigurationWorkspace(page);
    await page.addInitScript(() => {
      const fixture = (window as any).workspaceFixture;
      const original = fixture.profiles[0];
      fixture.profiles = Array.from({ length: 7 }, (_, index) => ({
        ...original, id: `filter-${index}`, name: index < 2 ? `工作配置 ${index}` : `其他配置 ${index}`,
      }));
      fixture.binding = null;
      const previous = (window as any).__TAURI_INTERNALS__.invoke;
      (window as any).__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
        if (command === 'delete_native_profile') {
          fixture.profiles = fixture.profiles.filter((profile: any) => profile.id !== args.id);
          return null;
        }
        if (command === 'list_projects') return [{ id: 'demo', name: '示例项目', path: 'C:/Projects/demo', available: true, preferredTool: 'kimi_code', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
        return previous(command, args);
      };
    });
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
    const group = page.getByRole('list', { name: '配置项' });
    const search = page.getByLabel('搜索配置', { exact: true });
    await search.fill('工作');
    await expect(group.getByRole('listitem')).toHaveCount(2);
    await page.getByRole('button', { name: '配置范围', exact: true }).click();
    await page.getByRole('option', { name: /示例项目/ }).click();
    await expect(search).toHaveValue('');
    await expect(group.getByRole('listitem')).toHaveCount(7);
    await search.fill('工作');
    await group.getByRole('button', { name: '工作配置 0 更多操作', exact: true }).click();
    await page.getByRole('menuitem', { name: '删除配置', exact: true }).click();
    await page.getByRole('dialog', { name: '删除配置', exact: true }).getByRole('button', { name: '取消', exact: true }).click();
    await expect(group.getByRole('listitem')).toHaveCount(2);
    await expect(search).toHaveValue('工作');

    await group.getByRole('button', { name: '工作配置 0 更多操作', exact: true }).click();
    await page.getByRole('menuitem', { name: '删除配置', exact: true }).click();
    await page.getByRole('dialog', { name: '删除配置', exact: true }).getByRole('button', { name: '删除', exact: true }).click();
    await expect(group.getByRole('listitem')).toHaveCount(1);
    await expect(search).toBeVisible();
    await expect(search).toHaveValue('工作');
    await expect(page.getByText('1 / 6', { exact: true })).toBeVisible();
    const clear = page.getByRole('button', { name: '清空搜索', exact: true });
    await expect(clear).toBeVisible();
    const usable = await clear.evaluate(element => {
      const box = element.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    expect(usable).toBe(true);
    await clear.click();
    await expect(group.getByRole('listitem')).toHaveCount(6);
    await expect(search).toBeVisible();
    await expect(search).toHaveValue('');

    await search.fill('不存在的配置');
    await expect(group.getByRole('listitem')).toHaveCount(0);
    await expect(page.getByText('0 / 6', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '清除搜索', exact: true }).click();
    await expect(group.getByRole('listitem')).toHaveCount(6);
    await expect(search).toHaveValue('');

    await page.getByRole('button', { name: '配置范围', exact: true }).click();
    await page.getByRole('option', { name: /^全局配置/ }).click();
    await expect(group.getByRole('listitem')).toHaveCount(6);
    await expect(search).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  });
}

for (const [width, height, name] of [[720, 560, 'minimum']] as const) {
  test(`unified Kimi editor keeps required fields and main controls reachable ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await setupConfigurationWorkspace(page);
    await page.getByRole('button', { name: '修改', exact: true }).last().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: /^one(?: ·|$)/ }).click();
    await expect(dialog.getByLabel('上下文上限', { exact: false }).first()).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^two(?: ·|$)/ })).not.toBeVisible();
    const primary = dialog.getByRole('button', { name: '保存配置', exact: true });
    const box = await primary.boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(height);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await primary.scrollIntoViewIfNeeded();
    await dialog.getByRole('button', { name: /^返回模型列表/ }).click();
    await expect(dialog.getByRole('button', { name: /^two(?: ·|$)/ })).toBeVisible();
  });
}

test('active configuration save only updates DB; explicit use changes the binding', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.getByRole('button', { name: '修改', exact: true }).last().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('配置名称').fill('只保存的配置');
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const before = await page.evaluate(() => (window as any).workspaceFixture);
  expect(before.binding.profileVersion).toBe(3);
  expect(before.profiles[0].version).toBe(4);
  expect(before.calls.filter((call: any) => call.command === 'apply_registered_native_profile')).toEqual([]);
  await page.locator('[data-profile-id="existing"]').getByRole('button', { name: '使用新版本', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).workspaceFixture.binding.profileVersion)).toBe(4);
});

test('a CLI without common fields opens native text and hides the empty tabs', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'cursor');
  await page.getByRole('button', { name: '通用配置', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: '连接与模型', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '常用设置', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '合并与来源', exact: true })).toHaveCount(0);
  await expect(dialog.getByText('此范围可使用原生文本编辑')).not.toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'settings 配置草稿' })).toBeVisible();
});

test('common save and explicit partial apply preserve each recovery target', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.getByRole('button', { name: '通用配置', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('通用参数')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '保存并使用', exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('通用配置影响')).toContainText('/tmp/project');
  await dialog.getByLabel('通用参数').fill('8');
  await expect(dialog.getByRole('button', { name: '保存通用配置', exact: true })).toBeEnabled();
  await dialog.getByText('更多保存操作', { exact: true }).click();
  await dialog.getByRole('button', { name: '保存并应用到继承范围', exact: true }).click();
  await expect(dialog.getByText('通用配置已保存；部分范围应用失败，可逐项重试。')).toBeVisible();
  const influenceSection = dialog.getByLabel('通用配置影响');
  const failure = dialog.getByRole('alert').filter({ hasText: '项目配置' });
  await expect(failure).toContainText('外部修改，请重新比较');
  await expect(failure.getByRole('button', { name: '重试此范围' })).toBeVisible();
  await expect(influenceSection).not.toContainText('written_for_next_session');
  await expect(influenceSection).not.toContainText('failed');
  await expect(influenceSection).not.toContainText('project:/tmp/project');
  await expect(influenceSection).toContainText('已保存，下次会话生效');
  await page.evaluate(() => { (window as any).configurationProtocol.commonFailures = []; });
  await failure.getByRole('button', { name: '重试此范围' }).click();
  const retried = dialog.getByRole('status').filter({ hasText: '项目配置' });
  await expect(retried).toContainText('已保存，下次会话生效');
  await expect(retried).not.toContainText('written_for_next_session');
  await expect(influenceSection).not.toContainText('project:/tmp/project');
  const calls = await page.evaluate(() => (window as any).configurationProtocol.calls);
  expect(calls.filter((call: any) => call.command === 'apply_common_configuration').at(-1).args.targets).toHaveLength(1);
});

test('invalid raw text survives subview switches and Escape protects the draft', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  const opener = page.getByRole('button', { name: '修改', exact: true }).last();
  await opener.click(); const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  await dialog.getByRole('button', { name: '原生文本', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'settings 配置草稿' }).fill('{broken');
  await expect(dialog.getByRole('alert').filter({ hasText: '原文语法无效' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: '常用设置', exact: true }).click();
  await dialog.getByRole('button', { name: '原生文本', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: 'settings 配置草稿' })).toHaveText('{broken');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog').filter({ hasText: '放弃未保存修改' })).toBeVisible();
  await page.getByRole('dialog').filter({ hasText: '放弃未保存修改' }).getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: 'settings 配置草稿' })).toHaveText('{broken');
});

for (const tool of ['codex']) {
  test(`registered ${tool} mounts its parameter editor for the current file`, async ({ page }) => {
    await setupConfigurationWorkspace(page, tool);
    await page.getByRole('button', { name: '正在使用的文件', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: '保存到当前文件', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '常用设置', exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: '常用设置', exact: true }).click();
    await expect(dialog.getByRole('button', { name: '保存到当前文件', exact: true })).toBeEnabled();
    await dialog.getByRole('button', { name: '保存到当前文件', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const calls = await page.evaluate(() => (window as any).configurationProtocol.calls);
    expect(calls.find((call: any) => call.command === 'save_configuration_draft').args.draft.subject).toBe('current');
    expect(calls.filter((call: any) => call.command === 'save_registered_native_profile')).toEqual([]);
  });
}

test('numeric middle state and API input survive account source and login return without shortcut submission', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.getByRole('button', { name: '修改', exact: true }).last().click(); const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  await dialog.getByText('密钥已保存到系统 · 空输入保留', { exact: true }).click();
  await dialog.getByRole('button', { name: '替换密钥', exact: true }).click();
  await dialog.getByLabel('API 密钥', { exact: true }).fill('synthetic-pending-key');
  await dialog.getByRole('button', { name: '常用设置', exact: true }).click();
  const number = dialog.getByLabel('上下文窗口（Token）', { exact: false });
  await number.focus(); await number.press('ControlOrMeta+A'); await number.pressSequentially('1e');
  await expect(number).toHaveValue('1e');
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: '连接与模型', exact: true }).click();
  await dialog.getByRole('radio', { name: '选择已管理账号', exact: true }).click();
  await expect(dialog.getByLabel('选择已管理账号')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+s');
  expect(await page.evaluate(() => (window as any).configurationProtocol.calls.filter((call: any) => call.command === 'save_configuration_draft'))).toEqual([]);
  await dialog.getByRole('button', { name: '登录新账号' }).click();
  await dialog.getByLabel('账号名称').fill('新登录账号'); await dialog.getByRole('button', { name: '添加并登录' }).click();
  const added = dialog.getByRole('listitem', { name: '新登录账号' });
  await expect(added.getByRole('button', { name: '选择并返回' })).toBeDisabled();
  await page.evaluate(() => { const value = (window as any).workspaceFixture.accounts.find((account: any) => account.id === 'new'); Object.assign(value, { state: 'signed_in', version: 3, pendingLogin: null, identity: { subject: 'new', email: 'new@example.test' }, context: { id: 'ctx-new' } }); window.dispatchEvent(new Event('focus')); });
  await expect(added.getByRole('button', { name: '选择并返回' })).toBeEnabled();
  await added.getByRole('button', { name: '选择并返回' }).click();
  await expect(dialog.getByRole('radio', { name: '选择已管理账号', exact: true })).toBeChecked();
  await dialog.getByRole('button', { name: '常用设置', exact: true }).click();
  await expect(number).toHaveValue('1e');
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: '连接与模型', exact: true }).click();
  await dialog.getByRole('radio', { name: '为此连接提供 API 密钥', exact: true }).click();
  await expect(dialog.getByLabel('API 密钥', { exact: true })).toHaveValue('synthetic-pending-key');
  await dialog.getByRole('button', { name: '常用设置', exact: true }).click(); await number.fill('16384');
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeEnabled();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(dialog).toHaveCount(0);
  const calls = await page.evaluate(() => (window as any).configurationProtocol.calls);
  const save = calls.find((call: any) => call.command === 'save_configuration_draft');
  expect(save.args.draft.profile.files.settings).toContain('16384');
  expect(save.args.draft.credential.source).toBe('api_key');
  expect(calls.filter((call: any) => call.command.includes('apply_'))).toEqual([]);
});

test('draft key diagnosis preserves independent sources and explicit removal never restores a stored key', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'pi');
  await page.getByRole('button', { name: '修改', exact: true }).last().click(); const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  await dialog.getByText('密钥已保存到系统 · 空输入保留', { exact: true }).click();
  await dialog.getByRole('button', { name: '替换密钥' }).click(); await dialog.getByLabel('API 密钥', { exact: true }).fill('synthetic-directory-key');
  await dialog.getByText('模型目录与连接检查', { exact: true }).click(); await dialog.getByRole('button', { name: '获取模型目录' }).click();
  await expect(dialog.getByText('密钥在草稿中 · 尚未保存到系统')).toBeVisible();
  const temporary = await page.evaluate(() => Object.keys((window as any).configurationProtocol.leases)[0]);
  await dialog.getByRole('radio', { name: '使用 CLI 当前登录或凭据', exact: true }).click(); await expect(dialog.getByRole('radio', { name: '使用 CLI 当前登录或凭据', exact: true })).toBeChecked();
  await dialog.getByRole('radio', { name: '为此连接提供 API 密钥', exact: true }).click();
  await expect(dialog.getByText('密钥在草稿中 · 尚未保存到系统')).toBeVisible();
  expect(await page.evaluate(() => Object.keys((window as any).configurationProtocol.leases))).toContain(temporary);
  await dialog.getByText('密钥在草稿中 · 尚未保存到系统', { exact: true }).click();
  await dialog.getByRole('button', { name: '移除密钥' }).click();
  await expect(dialog.getByLabel('API 密钥', { exact: true })).toBeVisible();
  const state = await page.evaluate(() => (window as any).configurationProtocol);
  const latest = Object.values(state.sessions).at(-1) as any;
  expect(latest.credential).toMatchObject({ source: 'api_key', secretRef: null, remove: true });
  expect(latest.profile.connection.secretRef).toBeNull();
  expect(state.calls.filter((call: any) => call.command === 'set_connection_secret')).toEqual([]);
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('dialog').filter({ hasText: '放弃未保存修改' }).getByRole('button', { name: '放弃修改' }).click();
  await expect.poll(() => page.evaluate(() => Object.keys((window as any).configurationProtocol.leases))).toEqual([]);
  expect(await page.evaluate(() => (window as any).workspaceFixture.profiles[0].connection.secretRef)).toBe('saved-original');
});

test('directory multi-select keeps edited model parameters and missing Kimi metadata remains invalid', async ({ page }) => {
  await setupConfigurationWorkspace(page);
  await page.getByRole('button', { name: '修改', exact: true }).last().click(); const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  await dialog.getByRole('button', { name: /^one(?: ·|$)/ }).click(); await dialog.getByLabel('模型 one', { exact: true }).getByLabel('上下文上限', { exact: false }).fill('32768');
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: /^返回模型列表/ }).click();
  await dialog.getByText('模型目录与连接检查', { exact: true }).click(); await dialog.getByRole('button', { name: '获取模型目录' }).click();
  const directory = dialog.getByLabel('模型目录', { exact: true }); await directory.getByLabel('one', { exact: true }).check(); await directory.getByLabel('new-1', { exact: true }).check(); await directory.getByLabel('new-2', { exact: true }).check();
  await directory.getByRole('button', { name: '添加所选模型' }).click();
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('alert').filter({ hasText: 'new-1 缺少必填上下文' })).toBeVisible();
  await dialog.getByRole('button', { name: /^one(?: ·|$)/ }).click(); await expect(dialog.getByLabel('上下文上限', { exact: false }).first()).toHaveValue('32768');
  await dialog.getByRole('button', { name: /^返回模型列表/ }).click();
  for (const id of ['new-1','new-2']) { await dialog.getByRole('button', { name: new RegExp(`^${id}(?: ·|$)`) }).click(); await dialog.getByLabel(`模型 ${id}`, { exact: true }).getByLabel('上下文上限', { exact: false }).fill('8192'); await dialog.getByRole('button', { name: /^返回模型列表/ }).click(); }
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeEnabled();
});

for (const choice of ['使用本次'] as const) {
  test(`current conflict ${choice} rebases safely and preserves the rest of the draft`, async ({ page }) => {
    await setupConfigurationWorkspace(page, 'codex'); await page.getByRole('button', { name: '正在使用的文件', exact: true }).click();
    const dialog = page.getByRole('dialog'); await dialog.getByLabel('模型', { exact: true }).fill('my-edited-model');
    await expect(dialog.getByRole('button', { name: '保存到当前文件' })).toBeEnabled();
    await page.evaluate(() => { const state = (window as any).configurationProtocol; const view = JSON.parse(state.disk.settings); view.values.model = 'external-model'; view.values.external = 'preserve'; state.disk.settings = JSON.stringify(view); });
    await dialog.getByRole('button', { name: '保存到当前文件' }).click();
    await expect(dialog.locator('[data-banner="conflict"]')).toHaveCount(1);
    const compare = dialog.getByRole('button', { name: choice === '使用本次' ? '使用本次内容' : '保留当前文件', exact: true });
    await expect(compare).toBeVisible(); await compare.click();
    await expect(dialog.getByRole('status').filter({ hasText: '比较基线已更新' })).toContainText('比较基线已更新');
    await dialog.getByRole('button', { name: '保存到当前文件' }).click(); await expect(dialog).toHaveCount(0);
    const disk = JSON.parse(await page.evaluate(() => (window as any).configurationProtocol.disk.settings));
    expect(disk.values.model).toBe(choice === '使用本次' ? 'my-edited-model' : 'external-model');
    expect(await page.evaluate(() => (window as any).configurationProtocol.calls.filter((call: any) => call.command === 'read_registered_native_file_for_edit'))).toEqual([]);
  });
}

test('diff editor loading states are explicit and a failed chunk can be retried', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  let mode = 'hold';
  let release: (() => void) | null = null;
  await page.route(/\/assets\/CodeEditorImpl-[^?]*\.js(\?.*)?$/, async route => {
    if (mode === 'hold') {
      await new Promise<void>(resolve => { release = resolve; });
      await route.abort();
      return;
    }
    if (mode === 'fail') { await route.abort(); return; }
    await route.continue();
  });
  await page.getByRole('button', { name: '正在使用的文件', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '原生文本', exact: true }).click();
  await expect(dialog.getByText('正在准备编辑器…')).toBeVisible();
  await expect.poll(() => release !== null).toBe(true);
  mode = 'fail';
  release!();
  const failed = dialog.getByRole('alert').filter({ hasText: '编辑器加载失败' });
  await expect(failed).toBeVisible();
  await expect(dialog.getByText('加载编辑器…')).toHaveCount(0);
  mode = 'allow';
  await failed.getByRole('button', { name: '重试', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: 'settings 配置草稿' })).toBeVisible();
  await expect(dialog.getByText('加载编辑器…')).toHaveCount(0);
});

test('history replaces the current editor with sanitized typed preview and guards later changes', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex'); await page.getByRole('button', { name: '正在使用的文件', exact: true }).click(); const dialog = page.getByRole('dialog');
  await dialog.getByText('当前文件恢复', { exact: true }).click();
  // The stored version differs from the file by one field, so there is something to restore.
  await page.evaluate(() => { const state = (window as any).configurationProtocol; const value = JSON.parse(state.disk.settings); value.values.model = 'history-model'; state.backupOriginal = JSON.stringify(value, null, 2); });
  await dialog.getByRole('button', { name: '修改记录', exact: true }).click();
  const stamp = await page.evaluate(() => {
    const date = new Date(1_791_200_000_000);
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  });
  const versions = dialog.getByRole('listbox', { name: /个历史版本/ });
  await expect(versions.getByRole('option', { name: stamp })).toBeVisible();
  // The newest version is selected and compared without another click.
  await expect(versions.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
  await versions.getByRole('option').last().click();
  await expect(versions.getByRole('option').last()).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.getByLabel('修改记录').getByText('改了什么', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('修改记录').getByText('history-model').first()).toBeVisible();
  await dialog.getByText('查看这个版本的全文').click();
  await expect(dialog.getByRole('textbox', { name: '历史原文' })).toBeVisible();
  await expect(dialog.getByLabel('模型', { exact: true })).not.toBeVisible();
  await page.evaluate(() => { const state = (window as any).configurationProtocol; const value = JSON.parse(state.disk.settings); value.values.model = 'later-external'; state.disk.settings = JSON.stringify(value); });
  await dialog.getByRole('button', { name: '恢复这个版本', exact: true }).click();
  await expect(dialog.getByRole('alert').filter({ hasText: '历史比较后文件变化' })).toBeVisible();
  expect(JSON.parse(await page.evaluate(() => (window as any).configurationProtocol.disk.settings)).values.model).toBe('later-external');
  expect(await page.evaluate(() => (window as any).configurationProtocol.calls.filter((call: any) => ['preview_native_backup','restore_native_backup'].includes(call.command)))).toEqual([]);
  await dialog.getByRole('button', { name: '返回编辑' }).click(); await expect(dialog.getByLabel('模型', { exact: true })).toBeVisible();
});

test('native field units and merged origin distinguish inherited and explicit values', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex'); await page.getByRole('button', { name: '修改', exact: true }).last().click(); const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  await dialog.getByRole('button', { name: '常用设置' }).click();
  const number = dialog.getByLabel('上下文窗口（Token）', { exact: false }); await number.fill('8192');
  const field = number.locator('..');
  const info = field.getByRole('button', { name: '字段信息' });
  await expect(info).toHaveAttribute('aria-expanded', 'false');
  await info.click();
  await expect(info).toHaveAttribute('aria-expanded', 'true');
  await expect(field.getByText('本层显式值', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '合并与来源' }).click();
  await dialog.getByText('字段来源', { exact: true }).click();
  await expect(dialog.getByText('继承 · 通用配置', { exact: true })).toBeVisible();
  await expect(dialog.getByText('本层显式 · 命名配置', { exact: true })).toBeVisible();
});

test('a native file changed outside Cliora is never reported as in effect and can be applied again', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  const live = page.locator('[data-tools-live]');
  const row = page.locator('[data-profile-id="existing"]');
  await expect(row).toHaveAttribute('data-profile-state', 'active');
  await expect(live).toHaveCount(0);
  const comparisons = () => page.evaluate(() => (window as any).workspaceFixture.calls.filter((call: any) => call.command === 'get_registered_tool_workspace').length);
  // The backend supplies an advisory verdict; no full comparison IPC is needed.
  const checked = await comparisons();
  // Re-reading an unchanged scope consumes only the backend's compact verdict.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(comparisons).toBeGreaterThan(checked);
  await expect(row).toHaveAttribute('data-profile-state', 'active');
  await expect(live).toHaveCount(0);
  // Now the file no longer holds the applied value, while the applied record itself is untouched.
  await page.evaluate(() => { (window as any).workspaceFixture.appliedFileState = 'changed'; window.dispatchEvent(new Event('focus')); });
  await expect(row).toHaveAttribute('data-profile-state', 'external');
  await expect(row.getByText('原生文件已外部修改', { exact: true })).toBeVisible();
  await expect(row.getByText('原生文件被外部修改，需要重新应用', { exact: true })).toBeVisible();
  await expect(row.getByText('正在使用', { exact: true })).toHaveCount(0);
  await expect(row).not.toHaveAttribute('data-active', 'true');
  await expect(live).toHaveAttribute('data-live-state', 'external');
  await expect(live).toHaveAttribute('data-live-tone', 'warning');
  await expect(live).toContainText('外部修改');
  await expect(live).toContainText('工作配置');
  await expect(live).toContainText('原生文件已被外部修改，需要重新应用');
  await expect(live).not.toContainText('当前生效');
  // The one fix stays reachable from both the strip and the row.
  await expect(row.getByRole('button', { name: '重新应用', exact: true })).toBeEnabled();
  // The longer state copy still fits a narrow window without pushing the row actions out.
  await page.setViewportSize({ width: 640, height: 900 });
  const actions = await row.locator('[data-tools-row-actions]').boundingBox();
  expect(actions!.x + actions!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await live.getByRole('button', { name: '重新应用', exact: true }).click();
  await expect(row).toHaveAttribute('data-profile-state', 'active');
  await expect(live).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).workspaceFixture.calls.filter((call: any) => call.command === 'apply_registered_native_profile').length)).toBe(1);
  expect(await page.evaluate(() => (window as any).workspaceFixture.calls.filter((call: any) => call.command === 'compare_registered_application').length)).toBe(0);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(live).toHaveCount(0);
});

test('a comparison that cannot be read is unconfirmed instead of applied or invalid', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  const live = page.locator('[data-tools-live]');
  const row = page.locator('[data-profile-id="existing"]');
  await expect(row).toHaveAttribute('data-profile-state', 'active');
  const comparisons = () => page.evaluate(() => (window as any).workspaceFixture.calls.filter((call: any) => call.command === 'get_registered_tool_workspace').length);
  const checked = await comparisons();
  await page.evaluate(() => { (window as any).workspaceFixture.comparisonFailure = '原生文件读取失败：没有权限'; window.dispatchEvent(new Event('focus')); });
  await expect.poll(comparisons).toBeGreaterThan(checked);
  await expect(row).toHaveAttribute('data-profile-state', 'unconfirmed');
  await expect(row.getByText('状态未确认', { exact: true })).toBeVisible();
  await expect(row.getByText('应用记录或原生文件无法确认，需要重新应用', { exact: true })).toBeVisible();
  await expect(row.getByText('正在使用', { exact: true })).toHaveCount(0);
  await expect(row.getByText('绑定已失效', { exact: true })).toHaveCount(0);
  await expect(live).toHaveAttribute('data-live-state', 'unconfirmed');
  await expect(live).toHaveAttribute('data-live-tone', 'unknown');
  await expect(live).toContainText('无法确认');
  await expect(live).not.toContainText('当前生效');
  await expect(live).not.toContainText('已失效');
  await expect(row.getByRole('button', { name: '重新应用', exact: true })).toBeEnabled();
});

test('cancel request button stops a delayed directory while keeping draft edits and key lease', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.evaluate(() => { (window as any).configurationProtocol.delayDirectory = true; });
  await page.getByRole('button', { name: '修改', exact: true }).last().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  await dialog.getByLabel('配置名称').fill('保留取消后的草稿');
  await dialog.getByText('密钥已保存到系统 · 空输入保留', { exact: true }).click();
  await dialog.getByRole('button', { name: '替换密钥' }).click();
  await dialog.getByLabel('API 密钥', { exact: true }).fill('synthetic-cancel-key');
  await dialog.getByLabel('模型', { exact: true }).click();
  await dialog.getByRole('button', { name: '获取模型目录' }).click();
  await expect.poll(() => page.evaluate(() => !!(window as any).configurationProtocol.releaseDirectory)).toBe(true);
  const before = await page.evaluate(() => Object.values((window as any).configurationProtocol.sessions)[0]) as any;
  await dialog.getByLabel('配置名称').click();
  await dialog.getByText('连接检查与诊断', { exact: true }).click();
  await expect(dialog.getByRole('button', { name: '取消请求', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: '取消请求', exact: true }).click();
  await dialog.getByLabel('模型', { exact: true }).click();
  await expect(dialog.getByRole('button', { name: '获取模型目录' })).toBeEnabled();
  await page.evaluate(() => { (window as any).configurationProtocol.releaseDirectory(); });
  await expect(dialog.getByLabel('模型目录', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('配置名称')).toHaveValue('保留取消后的草稿');
  const after = await page.evaluate(() => Object.values((window as any).configurationProtocol.sessions)[0]) as any;
  expect(after.revision).toBe(before.revision);
  expect(after.requestGeneration).toBe(before.requestGeneration + 1);
  expect(after.profile.files).toEqual(before.profile.files);
  expect(after.credential).toEqual(before.credential);
  expect(await page.evaluate(ref => !!(window as any).configurationProtocol.leases[ref], before.credential.secretRef)).toBe(true);
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

for (const capability of ['writable'] as const) {
  test(`current key editing follows explicit source capability: ${capability}`, async ({ page }) => {
    await setupConfigurationWorkspace(page, 'codex');
    await page.evaluate(capability => {
      const state = (window as any).configurationProtocol;
      state.currentApiWritable = capability === 'writable'; state.omitSourceCapabilities = capability === 'missing';
      if (capability === 'managed') (window as any).workspaceFixture.effectiveContextId = 'managed-context';
      window.dispatchEvent(new Event('focus'));
    }, capability);
    await page.getByRole('button', { name: '正在使用的文件', exact: true }).click(); const dialog = page.getByRole('dialog');
    if (capability !== 'writable') {
      await expect(dialog.getByRole('radiogroup', { name: '凭据来源', exact: true })).toHaveCount(0);
      await expect(dialog.getByLabel('API 密钥', { exact: true })).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: '移除当前密钥' })).toHaveCount(0);
      return;
    }
    await dialog.getByRole('radio', { name: '为此连接提供 API 密钥', exact: true }).click();
    await expect(dialog.getByRole('radio', { name: '选择已管理账号' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '选择账号或登录新账号' })).toHaveCount(0);
    await dialog.getByLabel('API 密钥', { exact: true }).fill('synthetic-current-key');
    await dialog.getByRole('button', { name: '保存到当前文件', exact: true }).click(); await expect(dialog).toHaveCount(0);
    await page.getByRole('button', { name: '正在使用的文件', exact: true }).click();
    await dialog.getByRole('radio', { name: '为此连接提供 API 密钥', exact: true }).click();
    await dialog.getByLabel('API 密钥', { exact: true }).fill('synthetic-input-discarded-by-remove');
    await dialog.getByRole('button', { name: '移除当前密钥' }).click();
    await expect(dialog.getByLabel('API 密钥', { exact: true })).toHaveValue('');
    await dialog.getByRole('button', { name: '保存到当前文件', exact: true }).click();
    const saves = await page.evaluate(() => (window as any).configurationProtocol.calls.filter((call: any) => call.command === 'save_configuration_draft'));
    expect(saves[0].args.draft.credential.source).toBe('api_key');
    expect(saves[1].args.draft.credential).toMatchObject({ source: 'api_key', secretRef: null, remove: true });
    expect(await page.evaluate(() => (window as any).configurationProtocol.calls.filter((call: any) => call.command.includes('account_login')))).toEqual([]);
  });
}

test('model combobox shows a failed catalog fetch instead of the empty prompt', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  await page.evaluate(() => { (window as any).configurationProtocol.directoryFailure = '模型目录返回 HTTP 401（Bearer 认证）。请确认 API 地址、认证方式与所用密钥'; });
  const model = dialog.getByRole('combobox', { name: '模型', exact: true });
  await model.fill('');
  await expect(model).toHaveValue('');
  await model.blur();
  await model.click();
  await expect(dialog.getByRole('option')).toHaveCount(0);
  await expect(dialog.getByText('尚未获取模型目录，可直接输入')).toBeVisible();
  await dialog.getByRole('button', { name: '获取模型目录' }).click();
  const failure = '模型目录返回 HTTP 401（Bearer 认证）。请确认 API 地址、认证方式与所用密钥';
  await expect(dialog.getByText(failure)).toHaveCount(2);
  await expect(dialog.getByText('尚未获取模型目录，可直接输入')).toHaveCount(0);
  await expect(dialog.getByText(/目录已获取/)).toHaveCount(0);
});

test('Claude directory writes its default model field and common edits native effortLevel', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'claude_code');
  await page.getByRole('button', { name: '修改', exact: true }).last().click(); const dialog = page.getByRole('dialog');
  const defaultModel = dialog.getByLabel('默认模型', { exact: true });
  await defaultModel.click(); await dialog.getByRole('button', { name: '获取模型目录' }).click();
  await expect(dialog.getByText(/目录已获取 · \d+ 个模型已同步到模型选择框/)).toBeVisible();
  await defaultModel.fill('new-1');
  await dialog.getByRole('option', { name: 'new-1', exact: true }).click();
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click();
  await page.getByRole('button', { name: '通用配置', exact: true }).first().click();
  await dialog.getByLabel('默认推理 effort', { exact: true }).fill('xhigh');
  await dialog.getByRole('button', { name: '保存通用配置', exact: true }).click();
  const saves = await page.evaluate(() => (window as any).configurationProtocol.calls.filter((call: any) => call.command === 'save_configuration_draft'));
  expect(saves[0].args.draft.profile.editing.intents.at(-1)).toMatchObject({ field: 'default.model', target: 'configuration', value: 'new-1' });
  expect(JSON.parse(saves[0].args.draft.profile.files.settings).env.ANTHROPIC_MODEL).toBe('new-1');
  expect(JSON.parse(saves[1].args.draft.profile.files.settings).effortLevel).toBe('xhigh');
});

test('current native key target permits replace and remove without inventing HTTP diagnostics', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codebuddy');
  await page.evaluate(() => {
    const state = (window as any).configurationProtocol;
    state.currentApiWritable = true;
    state.nativeCredentialTarget = { identity: 'fixture-native-target', label: '原生环境密钥', role: 'settings', path: ['env', 'CODEBUDDY_API_KEY'], removePaths: [['env', 'CODEBUDDY_API_KEY'], ['env', 'CODEBUDDY_AUTH_TOKEN']] };
  });
  await page.getByRole('button', { name: '正在使用的文件', exact: true }).click(); const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: '为此连接提供 API 密钥', exact: true }).click();
  await expect(dialog.getByText('用于 原生环境密钥；保存后更新当前文件中的密钥。', { exact: true })).toBeVisible();
  await dialog.getByText('模型目录与连接检查', { exact: true }).click();
  await expect(dialog.getByRole('button', { name: '获取模型目录' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '检查连接', exact: true })).toBeDisabled();
  await dialog.getByLabel('API 密钥', { exact: true }).fill('synthetic-native-target-key');
  await dialog.getByRole('button', { name: '保存到当前文件', exact: true }).click(); await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: '正在使用的文件', exact: true }).click();
  await dialog.getByRole('radio', { name: '为此连接提供 API 密钥', exact: true }).click();
  await dialog.getByRole('button', { name: '移除当前密钥' }).click();
  await dialog.getByRole('button', { name: '保存到当前文件', exact: true }).click();
  const saves = await page.evaluate(() => (window as any).configurationProtocol.calls.filter((call: any) => call.command === 'save_configuration_draft'));
  expect(saves[0].args.draft.profile.connection).toBeNull();
  expect(saves[0].args.draft.draftConnection).toBeNull();
  expect(saves[0].args.draft.nativeCredentialTarget.identity).toBe('fixture-native-target');
  expect(saves[1].args.draft.credential.remove).toBe(true);
});

for (const document of [{ model: 'sonnet' }]) {
  test(`Claude common rejects local_settings model references: ${JSON.stringify(document)}`, async ({ page }) => {
    await setupConfigurationWorkspace(page, 'claude_code');
    await page.evaluate(() => { (window as any).configurationProtocol.commonFiles = { settings: '{"effortLevel":"high"}', local_settings: '{}' }; });
    await page.getByRole('button', { name: '通用配置', exact: true }).first().click(); const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '原生文本', exact: true }).click();
    await dialog.getByRole('button', { name: 'local_settings', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'local_settings 配置草稿' }).fill(JSON.stringify(document));
    await expect(dialog.getByRole('alert').filter({ hasText: '通用配置不允许模型引用' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '保存通用配置', exact: true })).toBeDisabled();
    expect(await page.evaluate(() => (window as any).configurationProtocol.calls.filter((call: any) => call.command === 'save_configuration_draft'))).toEqual([]);
  });
}


test('unknown old applied context retains saved configurations and explicit recovery without native reads', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.evaluate(() => {
    const fixture = (window as any).workspaceFixture;
    fixture.binding.appliedProfileAvailable = false; fixture.binding.appliedSummary = null;
    fixture.nativeContextError = '旧应用身份未知，请明确使用保存配置以恢复';
    window.dispatchEvent(new Event('focus'));
  });
  await expect(page.getByRole('alert').filter({ hasText: '旧应用身份未知' })).toBeVisible();
  await expect(page.getByRole('button', { name: '正在使用的文件', exact: true })).toHaveCount(0);
  // The applied record is unknown, so the row says the state cannot be confirmed and asks to apply again.
  await expect(page.locator('[data-profile-id="existing"]')).toHaveAttribute('data-profile-state', 'unconfirmed');
  await expect(page.locator('[data-profile-id="existing"]').getByText('状态未确认', { exact: true })).toBeVisible();
  await expect(page.locator('[data-profile-id="existing"]').getByText('绑定已失效', { exact: true })).toHaveCount(0);
  await expect(page.locator('[data-profile-id="existing"]').getByRole('button', { name: '重新应用', exact: true })).toBeEnabled();
  await page.locator('[data-profile-id="existing"]').getByRole('button', { name: '修改', exact: true }).click();
  await expect(page.getByRole('dialog').getByLabel('配置名称')).toHaveValue('工作配置');
  expect(await page.evaluate(() => (window as any).workspaceFixture.calls.filter((call: any) => call.command.includes('apply_')))).toEqual([]);
});

test('step progress marks finished steps and jumps to the matching card', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  // The step rail guides the quick screen; advanced navigates with its section tabs instead.
  const chain = dialog.getByRole('list', { name: '连接顺序' });
  await expect(chain.locator('li[data-done]')).toHaveCount(2);
  await dialog.getByRole('radio', { name: '为此连接提供 API 密钥', exact: true }).click();
  await expect(chain.locator('li')).toHaveText(['供应商', '登录', '模型']);
  await expect(chain.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  await expect(chain.locator('li[data-done]')).toHaveCount(2);
  const key = dialog.getByLabel('API 密钥', { exact: true });
  await key.fill('synthetic-step-key');
  await expect(chain.getByRole('button', { name: '登录（已完成）', exact: true })).toBeVisible();
  await expect(key).toHaveAttribute('type', 'password');
  await dialog.getByRole('button', { name: '显示', exact: true }).click();
  await expect(key).toHaveAttribute('type', 'text');
  await chain.getByRole('button', { name: /^模型/ }).click();
  await expect(dialog.getByLabel('模型', { exact: true })).toBeFocused();
});

test('a tool without a configuration port or provider connection hides login and model', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'cursor', false, false, ['cursor'], true, true);
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('此工具不提供供应商、请求地址、登录或模型连接')).toBeVisible();
  await expect(dialog.getByRole('list', { name: '连接顺序' })).toHaveCount(0);
  await expect(dialog.getByLabel('兼容配置连接')).toHaveCount(0);
  await expect(dialog.getByLabel('供应商 ID', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('请求地址', { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('radio', { name: '使用 CLI 当前登录或凭据', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('radio', { name: '为此连接提供 API 密钥', exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('模型', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('模型目录与连接检查', { exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).configurationProtocol.calls.some((call: any) => call.command === 'save_configuration_draft'))).toBe(true);
  const saved = await page.evaluate(() => (window as any).configurationProtocol.calls.filter((call: any) => call.command === 'save_configuration_draft').map((call: any) => call.args.draft.profile.connection ?? null));
  expect(saved).toEqual([null]);
});

test('codex named configuration hides restore for inherited and unset descriptor fields', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.evaluate(() => {
    (window as any).configurationProtocol.fieldOrigins = {
      'codex:model': 'explicit',
      'codex:model_reasoning_summary': 'inherited',
      'codex:model_verbosity': 'unset',
    };
  });
  await page.getByRole('button', { name: '修改', exact: true }).last().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  const explicitField = dialog.getByLabel('模型', { exact: true }).locator('xpath=../..');
  await expect(explicitField.getByRole('button', { name: '恢复默认', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '常用设置', exact: true }).click();
  const inheritedField = dialog.getByLabel('推理摘要', { exact: true }).locator('..');
  await expect(inheritedField.getByRole('button', { name: '恢复默认', exact: true })).toHaveCount(0);
  const unsetField = dialog.getByLabel('回答详细程度', { exact: true }).locator('..');
  await expect(unsetField.getByRole('button', { name: '恢复默认', exact: true })).toHaveCount(0);
  // A field the descriptor does not classify keeps the conservative restore affordance.
  const unknownField = dialog.getByLabel('推理强度（Codex 原生）', { exact: true }).locator('..');
  await expect(unknownField.getByRole('button', { name: '恢复默认', exact: true })).toBeVisible();
  // A session intent overrides the descriptor baseline back to explicit.
  await dialog.getByLabel('推理摘要', { exact: true }).fill('concise');
  await expect(inheritedField.getByRole('button', { name: '恢复默认', exact: true })).toBeVisible();
});

test('new configuration opens quick, and advanced keeps the same draft and model candidates', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  const quick = dialog.getByRole('button', { name: '快速配置', exact: true });
  const advanced = dialog.getByRole('button', { name: '高级配置', exact: true });
  await expect(quick).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('note')).toHaveCount(0);
  const nativeRadio = dialog.getByRole('radio', { name: '使用 CLI 当前登录或凭据', exact: true });
  const recommendedBy = await nativeRadio.getAttribute('aria-describedby');
  expect(recommendedBy).toBeTruthy();
  await expect(dialog.locator(`[id="${recommendedBy}"]`)).toHaveText('推荐');
  // The generated name is usable without typing, and advanced-only chrome is hidden.
  await expect(dialog.getByLabel('配置名称')).toHaveValue(/配置$/);
  await expect(dialog.getByRole('button', { name: '常用设置', exact: true })).toHaveCount(0);
  await expect(dialog.getByText('继承与其他选项', { exact: true })).toBeHidden();
  await expect(dialog.getByText('连接检查与诊断', { exact: true })).toBeHidden();
  const model = dialog.getByLabel('模型', { exact: true });
  await model.click();
  await dialog.getByRole('button', { name: '获取模型目录' }).click();
  await expect(dialog.getByRole('option', { name: 'new-1', exact: true })).toBeVisible();
  await model.fill('typed-model');
  await advanced.click();
  await expect(advanced).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('button', { name: '常用设置', exact: true })).toBeVisible();
  await expect(dialog.getByLabel('配置名称')).toHaveValue(/配置$/);
  await expect(dialog.getByLabel('模型', { exact: true })).toHaveValue('typed-model');
  await quick.click();
  await expect(dialog.getByRole('button', { name: '常用设置', exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('模型', { exact: true })).toHaveValue('typed-model');
  await model.click();
  // The fetched candidates survive the round trip: the level switch only changes visibility.
  await expect(dialog.getByRole('option', { name: 'new-1', exact: true })).toBeVisible();
  // Raw text and its validity belong to the same draft as well.
  await advanced.click();
  await dialog.getByRole('button', { name: '原生文本', exact: true }).click();
  const raw = dialog.getByRole('textbox', { name: 'settings 配置草稿' });
  await raw.fill('{broken');
  await expect(dialog.getByRole('alert').filter({ hasText: '原文语法无效' })).toBeVisible();
  await quick.click();
  await expect(dialog.getByRole('textbox', { name: 'settings 配置草稿' })).toHaveCount(0);
  await advanced.click();
  await expect(dialog.getByRole('textbox', { name: 'settings 配置草稿' })).toHaveText('{broken');
});

test('nothing scrolls past above the pinned configuration tabs', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 600 });
  await setupConfigurationWorkspace(page, 'codex');
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  const gap = () => dialog.getByRole('button', { name: '连接与模型', exact: true }).evaluate((tab) => {
    const head = tab.closest('nav')!.parentElement!;
    let scroller = head.parentElement!;
    while (getComputedStyle(scroller).overflowY !== 'auto') scroller = scroller.parentElement!;
    scroller.scrollTop = 200;
    return { scrolled: scroller.scrollTop, gap: head.getBoundingClientRect().top - scroller.getBoundingClientRect().top };
  });
  await expect.poll(async () => (await gap()).scrolled).toBeGreaterThan(100);
  expect((await gap()).gap).toBeLessThanOrEqual(0.5);
});

for (const width of [720]) {
  test(`quick and advanced configuration fit ${width}px without horizontal overflow`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await setupConfigurationWorkspace(page, 'codex');
    await page.getByRole('button', { name: '新建配置' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: '快速配置', exact: true })).toHaveAttribute('aria-pressed', 'true');
    const quick = await dialog.evaluate(element => {
      const body = element.querySelector<HTMLElement>('.guide-dialog-body')!;
      const cards = [...body.querySelectorAll<HTMLElement>('[role="radio"]')];
      const right = body.getBoundingClientRect().right;
      return { dialog: element.scrollWidth - element.clientWidth, body: body.scrollWidth - body.clientWidth, clipped: cards.some(card => card.getBoundingClientRect().right > right + 1 || card.scrollWidth > card.clientWidth + 1 || card.scrollHeight > card.clientHeight + 1), page: document.documentElement.scrollWidth - innerWidth };
    });
    expect(quick).toEqual({ dialog: 0, body: 0, clipped: false, page: 0 });
    await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
    const advanced = await dialog.evaluate(element => {
      const body = element.querySelector<HTMLElement>('.guide-dialog-body')!;
      return { dialog: element.scrollWidth - element.clientWidth, body: body.scrollWidth - body.clientWidth, page: document.documentElement.scrollWidth - innerWidth };
    });
    expect(advanced).toEqual({ dialog: 0, body: 0, page: 0 });
  });
}

test('quick save-and-use reports an apply failure and keeps the draft for recovery', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.evaluate(() => { (window as any).configurationProtocol.applyFailure = '应用失败：原生文件被占用'; });
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '保存并使用', exact: true }).click();
  await expect(dialog.getByText('配置已保存，尚未使用', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('alert').filter({ hasText: '应用失败：原生文件被占用' })).toBeVisible();
  await expect(dialog).toBeVisible();
  const calls = await page.evaluate(() => (window as any).configurationProtocol.calls);
  expect(calls.filter((call: any) => call.command === 'apply_registered_native_profile')).toHaveLength(1);
});

test('closing an edit restores the configuration list scroll position', async ({ page }) => {
  // Short enough that the ninth of the compact rows starts below the fold.
  await page.setViewportSize({ width: 1360, height: 480 });
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript(() => {
    const fixture = (window as any).workspaceFixture;
    const base = fixture.profiles[0];
    fixture.profiles = Array.from({ length: 20 }, (_, index) => ({ ...base, id: `p${index}`, name: `配置 ${index}`, version: 1, revision: String(index) }));
    fixture.binding = null;
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  const main = page.locator('#main');
  await page.locator('[data-profile-id="p8"]').scrollIntoViewIfNeeded();
  const top = await main.evaluate(element => element.scrollTop);
  expect(top).toBeGreaterThan(0);
  await page.locator('[data-profile-id="p8"]').getByRole('button', { name: '修改', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('配置名称').fill('配置 8 更新');
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => main.evaluate(element => element.scrollTop)).toBe(top);
});

test('quick setup numbers visible steps from 1, avoids redundant back-dismiss chrome, and reveals gateway URL on API key selection', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: '快速配置', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // No redundant "← 返回列表" button alongside "关闭" and "取消".
  await expect(dialog.getByRole('button', { name: '返回列表' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeVisible();

  // Default native-login quick setup hides step 1 (connection) and numbers visible steps 1 -> 2.
  await expect(dialog.getByRole('list', { name: '连接顺序' }).locator('li')).toHaveText(['登录', '模型']);
  const visibleBadges = () => dialog.evaluate(element =>
    [...element.querySelectorAll<HTMLElement>('[data-config-step]')]
      .filter(step => step.getClientRects().length > 0)
      .map(step => step.querySelector('[class*="stepIndex"]')?.textContent?.trim() ?? ''),
  );
  await expect.poll(visibleBadges).toEqual(['1', '2']);

  // Horizontal scroll padding leaves >= 8px room so 4px focus rings never clip.
  const scrollPadding = await dialog.evaluate(element => {
    const scroller = element.querySelector<HTMLElement>('[class*="scroll"]');
    return scroller ? Number.parseFloat(getComputedStyle(scroller).paddingLeft) : 0;
  });
  expect(scrollPadding).toBeGreaterThanOrEqual(8);

  // Selecting API key in Quick mode reveals the gateway/request URL directly and renumbers 1 -> 2 -> 3.
  await dialog.getByRole('radio', { name: '为此连接提供 API 密钥', exact: true }).click();
  await expect(dialog.getByLabel('请求地址', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('list', { name: '连接顺序' }).locator('li')).toHaveText(['供应商', '登录', '模型']);
  await expect.poll(visibleBadges).toEqual(['1', '2', '3']);
});

test('deleting an active sole profile unbinds it, keeps native files visible, and refreshes the board', async ({ page }) => {
  await installConfigurationWorkspace(page, 'antigravity');
  await page.addInitScript(() => {
    const fixture = (window as any).workspaceFixture;
    fixture.profiles[0] = {
      ...fixture.profiles[0],
      id: 'ag-active',
      name: 'Antigravity 配置',
      version: 2,
      revision: 'rev-ag-2',
      authentication: { kind: 'native' },
      connection: null,
    };
    fixture.binding = {
      ...fixture.binding,
      profileId: 'ag-active',
      profileVersion: 2,
      appliedProfileAvailable: true,
      appliedSummary: {
        authentication: { kind: 'native' },
        providerId: null,
        baseUrl: null,
        model: null,
        contextId: null,
        profileVersion: 2,
        profileRevision: 'rev-ag-2',
      },
    };
    const previous = (window as any).__TAURI_INTERNALS__.invoke;
    (window as any).__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'delete_native_profile') {
        fixture.calls.push({ command, args });
        fixture.profiles = fixture.profiles.filter((profile: any) => profile.id !== args.id);
        if (fixture.binding?.profileId === args.id) fixture.binding = null;
        return null;
      }
      return previous(command, args);
    };
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();

  const liveStrip = page.locator('[data-tools-live]');
  await expect(liveStrip).toHaveCount(0);
  const activeRow = page.locator('[data-profile-id="ag-active"]');
  await expect(activeRow).toHaveAttribute('data-active', 'true');
  await expect(page.locator('[data-kind="native"]')).toBeVisible();

  // Opening delete on an active profile explains unbinding while keeping native files on disk.
  await activeRow.getByRole('button', { name: 'Antigravity 配置 更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '删除配置', exact: true }).click();
  const confirmDialog = page.getByRole('dialog', { name: '删除配置', exact: true });
  await expect(confirmDialog).toContainText('“Antigravity 配置”当前正在使用');
  await expect(confirmDialog).toContainText('原生配置文件会原样保留');
  await confirmDialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(activeRow).toBeVisible();
  await expect(liveStrip).toHaveCount(0);

  // Confirming deletes the active sole profile, clears the binding, and preserves the native file entry.
  await activeRow.getByRole('button', { name: 'Antigravity 配置 更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '删除配置', exact: true }).click();
  await page.getByRole('dialog', { name: '删除配置', exact: true }).getByRole('button', { name: '删除', exact: true }).click();

  await expect(page.locator('[data-profile-id="ag-active"]')).toHaveCount(0);
  await expect(liveStrip).toHaveAttribute('data-live-state', 'unapplied');
  await expect(liveStrip).toContainText('未应用');
  await expect(page.locator('[data-kind="native"]')).toBeVisible();
  await expect(page.getByText('还没有命名配置', { exact: true })).toBeVisible();
  await expect(page.getByText('已删除正在使用的配置记录并解除绑定；当前原生文件已保留。', { exact: true })).toBeVisible();
  const deleteCalls = await page.evaluate(() =>
    (window as any).workspaceFixture.calls.filter((entry: any) => entry.command === 'delete_native_profile'),
  );
  expect(deleteCalls).toEqual([
    { command: 'delete_native_profile', args: { id: 'ag-active', expectedVersion: 2, expectedRevision: 'rev-ag-2' } },
  ]);
});

test('deleting an active profile when sibling profiles exist keeps siblings ready to use', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript(() => {
    const fixture = (window as any).workspaceFixture;
    const base = fixture.profiles[0];
    fixture.profiles = [
      { ...base, id: 'p-active', name: '当前配置', version: 3, revision: 'rev-active-3' },
      { ...base, id: 'p-backup', name: '备用配置', version: 1, revision: 'rev-backup-1' },
    ];
    fixture.binding = {
      ...fixture.binding,
      profileId: 'p-active',
      profileVersion: 3,
      appliedProfileAvailable: true,
      appliedSummary: {
        ...fixture.binding.appliedSummary,
        profileVersion: 3,
        profileRevision: 'rev-active-3',
      },
    };
    const previous = (window as any).__TAURI_INTERNALS__.invoke;
    (window as any).__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'delete_native_profile') {
        fixture.calls.push({ command, args });
        fixture.profiles = fixture.profiles.filter((profile: any) => profile.id !== args.id);
        if (fixture.binding?.profileId === args.id) fixture.binding = null;
        return null;
      }
      return previous(command, args);
    };
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();

  await expect(page.locator('[data-profile-id="p-active"]')).toHaveAttribute('data-active', 'true');
  await page.locator('[data-profile-id="p-active"]').getByRole('button', { name: '当前配置 更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '删除配置', exact: true }).click();
  const confirmDialog = page.getByRole('dialog', { name: '删除配置', exact: true });
  await expect(confirmDialog).toContainText('“当前配置”当前正在使用');
  await confirmDialog.getByRole('button', { name: '删除', exact: true }).click();

  await expect(page.locator('[data-profile-id="p-active"]')).toHaveCount(0);
  await expect(page.locator('[data-tools-live]')).toHaveAttribute('data-live-state', 'unapplied');
  const backup = page.locator('[data-profile-id="p-backup"]');
  await expect(backup).toBeVisible();
  await expect(backup).toHaveAttribute('data-profile-state', 'saved');
  await expect(backup.getByRole('button', { name: '使用', exact: true })).toBeEnabled();
});

test('sign-in choices grow with wrapped text instead of touching their border', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.setViewportSize({ width: 1360, height: 1000 });
  await page.getByRole('button', { name: '新建配置', exact: true }).first().click();
  const cards = page.locator('[class*="sourceChoices"] [role="radio"]');
  await expect(cards.first()).toBeVisible();
  const gaps = await cards.evaluateAll((nodes) => {
    for (const node of nodes) node.querySelector('small')!.textContent = 'Use the account already signed in here, with the settings it has';
    return nodes.map((node) => {
      const card = node.getBoundingClientRect(), copy = node.querySelector('[class*="sourceCopy"]')!.getBoundingClientRect();
      return Math.min(copy.top - card.top, card.bottom - copy.bottom);
    });
  });
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(5);
});

test('the groups of the editor are the shared segmented control in both themes', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '高级配置', exact: true }).click();
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    for (const name of ['快速配置', '常用设置']) {
      const button = dialog.getByRole('button', { name, exact: true });
      await expect(button, theme).toHaveAttribute('aria-pressed', 'false');
      // Only the chosen one is raised; the others lie flat on the track without a frame.
      await expect(button, theme).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(button, theme).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    }
    await expect(dialog.getByRole('button', { name: '高级配置', exact: true }), theme).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
});
