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

test('a native file changed outside Cliora is never reported as in effect and can be applied again', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'codex');
  const live = page.locator('[data-tools-live]');
  const row = page.locator('[data-profile-id="existing"]');
  await expect(row).toHaveAttribute('data-profile-state', 'active');
  await expect(live).toHaveCount(0);
  await expect(page.locator('[data-tools-current]')).toContainText('工作配置可用未设置额度查询');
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
  // The line above the rows stops calling it usable at the same time.
  await expect(page.locator('[data-tools-current]')).toHaveAttribute('data-tools-current', 'external');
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
  const moreMenu = page.locator('[data-tools-actions]').getByRole('button', { name: '更多配置操作' });
  await moreMenu.click();
  await expect(page.locator('[data-kind="native"]')).toBeVisible();
  await page.keyboard.press('Escape');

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
  await moreMenu.click();
  await expect(page.locator('[data-kind="native"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('还没有命名配置', { exact: true })).toBeVisible();
  await expect(page.getByText('已删除正在使用的配置记录并解除绑定；当前原生文件已保留。', { exact: true })).toBeVisible();
  const deleteCalls = await page.evaluate(() =>
    (window as any).workspaceFixture.calls.filter((entry: any) => entry.command === 'delete_native_profile'),
  );
  expect(deleteCalls).toEqual([
    { command: 'delete_native_profile', args: { id: 'ag-active', expectedVersion: 2, expectedRevision: 'rev-ag-2' } },
  ]);
});


test('speed checks retain completed rows on cancellation, distinguish skips and discard a superseded batch', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript(() => {
    const host = window as any;
    const fixture = host.workspaceFixture;
    fixture.profiles = ['a', 'b', 'c', 'd', 'e'].map(id => ({ ...fixture.profiles[0], id, name: 'Profile ' + id }));
    fixture.binding = null;
    const { invoke } = host.__TAURI_INTERNALS__;
    host.speedCalls = [];
    host.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'batch_check_registered_connections') {
        host.speedCalls.push(args);
        const check = (id: string, state: string, format = 'passed') => ({
          id, toolId: args.toolId, checkedAt: 123, cancelled: id === 'd',
          check: { format: { state: format, message: '地址格式有误' }, connectivity: { state, latencyMs: state === 'passed' ? 37 : null, message: '目录' } },
        });
        return new Promise(resolve => {
          host.completeSpeed = () => resolve([check('a', 'passed'), check('b', 'skipped'), check('c', 'skipped', 'failed'), check('d', 'skipped')]);
        });
      }
      if (command === 'cancel_batch_connection_check') {
        host.speedCalls.push(args);
        if (host.speedCalls.length === 2) host.completeSpeed();
        return;
      }
      return invoke(command, args);
    };
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  const all = page.getByRole('button', { name: '全部测速', exact: true });
  const row = (id: string) => page.locator('[data-profile-id="' + id + '"]');
  await all.click();
  await expect(row('a')).toContainText('测速中');
  await page.getByRole('button', { name: '取消测速' }).click();
  await expect(row('a')).toContainText('37 ms');
  await expect(row('b')).toContainText('已跳过');
  await expect(row('c')).toContainText('连接失败');
  await expect(row('d')).toContainText('已取消');
  await expect(row('e')).toContainText('无结果');
  await row('a').getByRole('button', { name: 'Profile a 更多操作' }).click();
  await page.getByRole('menuitem', { name: '测试连通性' }).click();
  await expect(row('a')).toContainText('测速中');
  await row('b').getByRole('button', { name: 'Profile b 更多操作' }).click();
  await expect(page.getByRole('menuitem', { name: '测试连通性' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    (window as any).workspaceFixture.profiles[0].version++;
    window.dispatchEvent(new CustomEvent('cliora:profile-switched', { detail: { toolId: 'codex' } }));
  });
  await expect(all).toBeVisible();
  const requests = await page.evaluate(() => {
    (window as any).completeSpeed();
    return (window as any).speedCalls;
  });
  expect(requests).toHaveLength(4);
  expect(requests[0].profileIds).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect(requests[2].profileIds).toEqual(['a']);
  expect(requests[1].batchId).toBe(requests[0].batchId);
  expect(requests[3].batchId).toBe(requests[2].batchId);
  await expect(row('a')).not.toContainText(/37 ms|测速中/);
});

test('palette loads saved choices once without tool probes and requires review of external changes', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex', true, false, ['codex', 'kimi_code']);
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: '页面' })).toBeVisible();
  // The workbench may read the choices for its own quota line while it starts. Its prompts come last; only what the palette reads is counted.
  await expect.poll(() => page.evaluate(() => (window as any).workspaceFixture.calls.some((item: any) => item.command === 'query_prompts'))).toBe(true);
  await page.evaluate(() => {
    const host = window as any;
    host.workspaceFixture.calls = [];
    host.workspaceFixture.binding = null;
    host.workspaceFixture.nativeFile = { format: 'toml', current: 'model = "external"', proposed: 'model = "one"' };
    host.configurationProtocol.applyFailure = '外部修改，请确认接管';
  });
  await page.keyboard.press('Control+K');
  const palette = page.getByRole('dialog', { name: '快速前往' });
  await palette.getByRole('combobox').fill('工作配置');
  await expect(palette.getByRole('option', { name: /切换配置.*工作配置/ })).toBeVisible();
  const calls = await page.evaluate(() => (window as any).workspaceFixture.calls.map((item: any) => item.command));
  expect(calls.filter((name: string) => name === 'list_profile_choices')).toHaveLength(1);
  expect(calls).not.toContain('get_registered_tool_workspace');
  await palette.getByRole('combobox').press('Enter');
  const comparison = page.getByRole('dialog', { name: '比较当前文件与本次配置' });
  await expect(comparison).toBeVisible();
  await expect(comparison.getByText('model = "external"')).toBeVisible();
  const writes = await page.evaluate(() => (window as any).workspaceFixture.calls
    .filter((item: any) => item.command === 'apply_registered_native_profile'));
  expect(writes).toHaveLength(1);
  expect(writes[0].args).toMatchObject({ toolId: 'codex', profileId: 'existing', scope: 'global', allowTakeover: false });
});

test('a diagnostic that fails again takes the earlier fixes of that CLI away', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript(() => {
    const host = window as any;
    const { invoke } = host.__TAURI_INTERNALS__;
    host.workspaceFixture.appliedFileState = 'changed';
    host.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command !== 'run_doctor') return invoke(command, args);
      if (host.doctorFails) throw { message: '不可用' };
      return {
        scopeToolId: args.toolId, summary: { total: 1, errors: 1, warnings: 0, ok: 0, info: 0 },
        items: [{ id: 'single', title: '当前 CLI 的诊断项', toolId: args.toolId, category: 'configuration',
          severity: 'error', detail: '测试', actions: [{ kind: 'open_config', label: '修复当前配置' }] }],
      };
    };
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  const open = page.locator('[data-tool-diagnostics]');
  await expect(open).toHaveAttribute('data-issue', 'true');
  await open.click();
  const report = page.locator('[data-diagnostics]');
  await expect(report.locator('[data-finding]')).toHaveCount(1);
  await expect(report.locator('[data-fix="config"]')).toBeVisible();
  await page.evaluate(() => { (window as any).doctorFails = true; });
  await report.getByRole('button', { name: '重新检查' }).click();
  await expect(report.locator('[data-doctor-failed]')).toContainText('不可用');
  await expect(report.locator('[data-finding]')).toHaveCount(0);
  await expect(report.locator('[data-fix]')).toHaveCount(0);
});
