import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

test('plugin search and read-only filter expose relevant actions without changing state', async ({ page }) => {
  await setup(page);
  await page.getByLabel('搜索插件').fill('no-match');
  await expect(page.getByRole('listitem')).toHaveCount(0);
  await expect(page.locator('.empty-state')).toHaveCount(0);
  await page.getByRole('button', { name: '清除筛选' }).click();
  await page.getByLabel('插件状态筛选').selectOption('readonly');
  await expect(page.getByText('Organization plugin', { exact: true })).toBeVisible();
  await expect(page.getByText('Fixture plugin', { exact: true })).toHaveCount(0);
  await page.getByRole('listitem').getByRole('button').click();
  await expect(page.getByRole('article', { name: '插件详情' }).getByRole('button', { name: '卸载', exact: true })).toBeDisabled();
});

/** Install lives in a dialog opened from the list header's + button. */
async function openInstall(page: Page) {
  await page.getByRole('button', { name: '安装新插件', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '安装新插件' })).toBeVisible();
}

async function setup(page: Page, deferFull = false, deferWorkspace = false, deferContext = deferWorkspace, catalog = false, extended = false, noPreview = false, emptyEntries = false, installless = false, updateOnly = false, toolId = 'claude_code', initialScanFailure = false, skillsCapability = true, editableHooks = false, failPluginSave = false) {
  const extendedPath = String.raw`\\?\C:\Users\fixture\.grok\plugins\example-dev`;
  const extendedResource = String.raw`\\?\UNC\server\share\plugins\example-dev\agents`;
  await page.addInitScript(({ holdFull, holdWorkspace, holdContext, catalog, extended, noPreview, emptyEntries, installless, updateOnly, toolId, initialScanFailure, skillsCapability, editableHooks, failPluginSave, extendedPath, extendedResource }) => {
    const entry = { id: 'fixture@market', name: 'Fixture plugin', source: 'fixture@market', version: '1.0.0', scope: 'user', enabled: true, state: 'installed_load_unknown', policy: 'AVAILABLE · ON_INSTALL', readOnly: false, root: '/fixture/plugins/fixture', resources: [{ kind: 'agents', path: '/fixture/plugins/fixture/agents', ownerId: 'fixture@market' }] };
    const state = { holdWorkspace, calls: [] as any[], entries: emptyEntries ? [] : [entry, { ...entry, id: 'required@market', name: 'Organization plugin', policy: 'REQUIRED', readOnly: true }], fail: false, releaseFull: null as (() => void) | null, releaseWorkspace: null as (() => void) | null, releaseContext: null as (() => void) | null, contextId: 'ctx-fixture', baseline: 'fixture-baseline', failScan: initialScanFailure, holdFirstOperation: false, releaseOperation: null as (() => void) | null, operationCalls: 0, nullOperationSnapshot: false, rewriteInstall: false, holdNextScan: false, releaseNextScan: null as (() => void) | null, inspectCalls: [] as string[], readCalls: [] as string[], revealCalls: [] as Array<string | null>, failInspect: false, saveCalls: [] as any[], failPluginSave };
    if (catalog) state.entries.push({ ...entry, id: 'lark@official', name: 'Lark', source: 'lark@official', enabled: null, readOnly: true, state: 'not_installed', policy: '官方市场条目未安装', resources: [] });
    if (extended) state.entries.push({ ...entry, id: 'example-dev', name: 'example-dev', source: extendedPath, root: extendedPath, readOnly: true, resources: [{ kind: 'agents', path: extendedResource, ownerId: 'example-dev' }] });
    const snapshot = (target: any) => ({ target, capability: { version: '2.1.287', sources: 'plugin@marketplace', actions: updateOnly ? ['update'] : installless ? ['enable', 'disable', 'uninstall'] : ['install', 'update', 'enable', 'disable', 'uninstall'], project: true, detail: '重启会话后加载' }, entries: state.entries.map(item => ({ ...item })), baseline: state.baseline, detail: '静态列表，加载未验证' });
    Object.assign(window, { isTauri: true, pluginsHarness: state, __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
      state.calls.push({ command, args });
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: [toolId], theme: 'system' }, tools: [{ id: toolId, name: toolId === 'pi' ? 'Pi' : 'Claude Code' }] };
      if (command === 'list_cli_adapters') return { registered: [{ id: toolId, name: toolId === 'pi' ? 'Pi' : 'Claude Code', interfaceFormats: ['anthropic_messages'], management: { skills: skillsCapability }, login: { hint: '原生登录' } }], managedIds: [toolId], preservedUnknown: [] };
      if (command === 'list_projects') return [{ id: 'project', name: '测试项目', path: '/fixture/project', available: true, selectedProfiles: {}, appliedProfiles: {} }];
      if (['list_usage_queries', 'list_usage_cache', 'list_accounts'].includes(command)) return [];
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command.startsWith('plugin:event|')) return 1;
      if (command === 'get_registered_tool_context') {
        if (holdContext) await new Promise<void>(resolve => { state.releaseContext = resolve; });
        return { effectiveContextId: state.contextId, nativeContextError: null };
      }
      if (command === 'get_registered_tool_workspace') {
        if (state.holdWorkspace && !args.summary) await new Promise<void>(resolve => { state.releaseWorkspace = resolve; });
        return { probe: { tool: toolId, selectedPath: 'C:/claude.cmd', installations: [], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['anthropic_messages'], providerPresets: [], dependencies: [] }, profiles: [], effectiveContextId: 'ctx-fixture', binding: null, snapshots: [], common: null, customPath: null, recoveryNeeded: [] };
      }
      if (command === 'preview_native_plugins') {
        if (noPreview) return null;
        if (holdFull) return { ...snapshot(args.target), baseline: '', capability: { ...snapshot(args.target).capability, actions: [] }, entries: emptyEntries ? [] : [{ ...entry, readOnly: true, enabled: null, state: 'inventory_pending' }] };
      }
      if (command === 'scan_native_plugins') {
        if (state.failScan) throw { message: '扫描暂时失败' };
        if (state.holdNextScan) {
          state.holdNextScan = false;
          await new Promise<void>(resolve => { state.releaseNextScan = resolve; });
        }
        if (holdFull) await new Promise<void>(resolve => { state.releaseFull = resolve; });
        return snapshot(args.target);
      }
      if (command === 'inspect_native_plugin') {
        state.inspectCalls.push(args.pluginId);
        if (state.failInspect) throw { message: '读取插件目录失败' };
        const root = '/fixture/plugins/fixture';
        const items = args.pluginId === 'fixture@market' ? [
          { kind: 'agents', name: 'reviewer', description: 'Reviews code', path: `${root}/agents/reviewer.md`, location: `${root}/agents/reviewer.md`, format: 'markdown' },
          { kind: 'agents', name: 'planner', description: null, path: `${root}/agents/planner.md`, location: `${root}/agents/planner.md`, format: 'markdown' },
          { kind: 'skills', name: 'lint-check', description: 'Runs lint', path: `${root}/skills/lint/SKILL.md`, location: `${root}/skills/lint`, format: 'markdown' },
          { kind: 'commands', name: 'review', description: 'Review the current diff', path: `${root}/commands/review.md`, location: `${root}/commands/review.md`, format: 'markdown' },
          { kind: 'mcp', name: 'docs', description: 'npx -y docs-server', path: `${root}/.mcp.json`, location: `${root}/.mcp.json`, format: 'json' },
          editableHooks
            ? { kind: 'hooks', name: 'fixture-hook', description: 'PostToolUse', path: `${root}/hooks.json`, location: `${root}/hooks.json`, format: 'json' }
            : { kind: 'hooks', name: 'PreToolUse', description: '2', path: `${root}/hooks/hooks.json`, location: `${root}/hooks/hooks.json`, format: 'json' },
        ] : args.pluginId === 'example-dev' ? [
          { kind: 'agents', name: 'explorer', description: 'Explore', path: `${extendedResource}\\explorer.md`, location: `${extendedResource}\\explorer.md`, format: 'markdown' },
        ] : [];
        return { pluginId: args.pluginId, root, manifest: args.pluginId === 'fixture@market' ? { description: 'Review helpers for pull requests.', author: 'Example Team', homepage: 'https://example.test/fixture', license: 'MIT', keywords: ['review', 'git'], path: `${root}/.claude-plugin/plugin.json` } : { description: null, author: null, homepage: null, license: null, keywords: [], path: null }, items, truncated: false };
      }
      if (command === 'read_native_plugin_file') {
        state.readCalls.push(args.path);
        const content = args.path.endsWith('.json') ? (editableHooks && args.path.endsWith('hooks.json')
          ? '{\n  "fixture-hook": {\n    "PostToolUse": [\n      { "matcher": "run_command", "hooks": [ { "type": "command", "command": "./fixture-hook.sh", "timeout": 10 } ] }\n    ]\n  }\n}\n'
          : '{\n  "mcpServers": { "docs": { "command": "npx" } }\n}') : '---\nname: reviewer\ndescription: Reviews code\n---\n# Reviewer\n\nRead the diff first.';
        return { path: args.path, content, format: args.path.endsWith('.json') ? 'json' : 'markdown', truncated: false, editable: editableHooks && args.path.endsWith('hooks.json') };
      }
      if (command === 'save_native_plugin_file') {
        state.saveCalls.push({ pluginId: args.pluginId, path: args.path, original: args.original, edited: args.edited });
        if (state.failPluginSave) throw { message: 'hook「fixture-hook」包含不支持的事件「SessionEnd」；原文件未更改' };
        return { transactionId: 'tx-plugin-edit', changedFiles: [args.path], status: 'applied' };
      }
      if (command === 'reveal_native_plugin_path') { state.revealCalls.push(args.path ?? null); return null; }
      // The Skills workspace reads one plugin skill so a contents jump can land on it.
      if (command === 'scan_native_skills') return [{ name: 'lint-check', path: '/fixture/plugins/fixture/skills/lint', digest: null, state: 'external', detail: 'Runs lint', packageId: null, source: 'plugin', pluginName: 'fixture@market', pluginEnabled: true, issues: [] }];
      if (command === 'read_native_skill') return { name: 'lint-check', path: args.directory, content: '---\nname: lint-check\ndescription: Runs lint\n---\n# Lint\n\nRun the linter before shipping.\n' };
      if (command === 'analyze_skill_document') return { name: 'lint-check', description: 'Runs lint', license: null, compatibility: null, metadata: [], allowedTools: [], extra: [], bodyLine: 4, issues: [] };
      if (command === 'list_skill_recovery_issues' || command === 'list_skill_packages' || command === 'list_skill_installations') return [];
      if (command === 'get_skill_enabled') return false;
      if (command === 'list_native_skill_files') return { files: [], truncated: false };
      if (command === 'resolve_native_skill_references') return (args.targets as string[]).map(() => null);
      if (command === 'scan_native_agents') return { target: args.target, capability: { version: '2.1.287', supported: true, format: 'markdown', template: '---\nname: new\n---\n', detail: '下一次委派加载' }, entries: [{ id: 'fixture@market:reviewer', name: 'reviewer', description: 'Reviews code', path: '/fixture/plugins/fixture/agents/reviewer.md', format: 'markdown', content: '---\nname: reviewer\ndescription: Reviews code\n---\nRead the diff first.', enabled: true, readOnly: true, owner: '插件：fixture@market', detail: '' }], baseline: 'agents-baseline', detail: '原生定义管理' };
      if (command === 'operate_native_plugin') {
        const req = args.request;
        if (req.target.contextId !== 'ctx-fixture' || req.baseline !== state.baseline) throw { message: '目标或基线错误' };
        state.operationCalls += 1;
        if (state.holdFirstOperation && state.operationCalls === 1) await new Promise<void>(resolve => { state.releaseOperation = resolve; });
        if (state.fail) return { status: 'failed_possible_side_effects', detail: '原生命令失败；已重新扫描实际状态，未宣称原子回滚', transactionId: null, snapshot: state.nullOperationSnapshot ? null : snapshot(req.target) };
        if (req.action === 'install') state.entries.push(state.rewriteInstall
          ? { ...entry, id: 'cursor-plugin', name: 'Cursor plugin', source: 'C:/Users/fixture/.cursor/plugins/cursor-plugin', root: 'C:/Users/fixture/.cursor/plugins/cursor-plugin' }
          : { ...entry, id: req.source, name: req.source, source: req.source });
        if (req.action === 'disable' || req.action === 'enable') state.entries.find(item => item.id === req.source)!.enabled = req.action === 'enable';
        if (req.action === 'uninstall') state.entries = state.entries.filter(item => item.id !== req.source);
        return { status: 'native_command_completed', detail: '原生命令已完成；现有会话未热加载。已重新扫描', transactionId: null, snapshot: state.nullOperationSnapshot ? null : snapshot(req.target) };
      }
      return null;
    } } });
  }, { holdFull: deferFull, holdWorkspace: deferWorkspace, holdContext: deferContext, catalog, extended, noPreview, emptyEntries, installless, updateOnly, toolId, initialScanFailure, skillsCapability, editableHooks, failPluginSave, extendedPath, extendedResource });
  await page.goto('/'); await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await page.getByRole('tab', { name: '插件', exact: true }).click();
  if (!deferWorkspace && !emptyEntries && !(deferFull && noPreview)) await expect(page.getByText('Fixture plugin', { exact: true })).toBeVisible();
}

test('native plugin lifecycle retains context, policy, ownership and load distinction', { tag: '@integration' }, async ({ page }) => {
  await setup(page);
  const card = page.getByRole('listitem').filter({ has: page.getByText('Fixture plugin', { exact: true }) });
  await expect(card.getByText('已启用', { exact: true })).toBeVisible();
  await card.getByRole('button').click();
  const details = page.getByRole('article', { name: '插件详情' });
  await expect(details.getByText('原生已安装 · 加载未验证')).toBeVisible();
  await expect(details.getByRole('heading', { name: '包含内容' })).toBeVisible();
  await expect(details.getByRole('list', { name: '插件内容' }).getByText('reviewer', { exact: true })).toBeVisible();
  await details.getByRole('button', { name: '禁用', exact: true }).click(); await expect(details.getByRole('button', { name: '启用' })).toBeVisible();
  await details.getByRole('button', { name: '启用' }).click();
  const managed = page.getByRole('listitem').filter({ has: page.getByText('Organization plugin', { exact: true }) });
  await managed.getByRole('button').click();
  await expect(details.getByRole('button', { name: '禁用' })).toBeDisabled(); await expect(details.getByRole('button', { name: '卸载' })).toBeDisabled();
  await openInstall(page);
  await page.getByLabel('插件来源', { exact: true }).fill('second@market'); await expect(page.getByRole('dialog').getByRole('button', { name: '安装插件' })).toBeDisabled();
  await page.getByRole('checkbox').check(); await page.getByRole('dialog').getByRole('button', { name: '安装插件' }).click();
  await expect(page.getByRole('dialog', { name: '安装新插件' })).toHaveCount(0);
  await expect(details.getByRole('heading', { name: 'second@market', exact: true })).toBeVisible();
  await expect(details.getByText('版本', { exact: true })).toBeVisible();
  await card.getByRole('button').click();
  await details.getByRole('button', { name: '更新' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  await details.getByRole('button', { name: '卸载' }).click(); await page.getByRole('dialog').getByRole('button', { name: '卸载', exact: true }).click(); await expect(page.getByText('Fixture plugin', { exact: true })).toHaveCount(0);
  const actions = await page.evaluate(() => (window as any).pluginsHarness.calls.filter((c: any) => c.command === 'operate_native_plugin').map((c: any) => c.args.request.action));
  expect(actions).toEqual(['disable', 'enable', 'install', 'update', 'uninstall']);
});

test('failed native operation retains rescanned state and allows explicit recovery scan', async ({ page }) => {
  await setup(page); await page.evaluate(() => { (window as any).pluginsHarness.fail = true; });
  const card = page.getByRole('listitem').filter({ has: page.getByText('Fixture plugin', { exact: true }) });
  await card.getByRole('button').click();
  const details = page.getByRole('article', { name: '插件详情' });
  await details.getByRole('button', { name: '禁用' }).click(); await expect(page.getByRole('alert')).toContainText('可能留下部分变更');
  await expect(page.getByRole('alert')).toContainText('原生命令失败；已重新扫描实际状态');
  await expect(details.getByRole('button', { name: '禁用' })).toBeEnabled(); await page.getByRole('button', { name: '重新扫描' }).first().click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).pluginsHarness.calls.filter((c: any) => c.command === 'scan_native_plugins').length)).toBeGreaterThan(1);
});

async function openFixture(page: Page) {
  await page.getByRole('listitem').filter({ has: page.getByText('Fixture plugin', { exact: true }) }).getByRole('button').first().click();
  const details = page.getByRole('article', { name: '插件详情' });
  await expect(details.getByRole('list', { name: '插件内容' })).toBeVisible();
  return details;
}

test('plugin details list bundled contents and filter them by kind', async ({ page }) => {
  await setup(page);
  const details = await openFixture(page);
  await expect(details.getByText('Review helpers for pull requests.')).toBeVisible();
  const items = details.getByRole('list', { name: '插件内容' });
  await expect(items.getByRole('listitem')).toHaveCount(6);
  await expect(items.getByText('2 个处理器')).toBeVisible();
  const filter = details.getByRole('group', { name: '按类型筛选' });
  await filter.getByRole('button', { name: /^Skill/ }).click();
  await expect(filter.getByRole('button', { name: /^Skill/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(items.getByRole('listitem')).toHaveCount(1);
  await expect(items.getByText('lint-check', { exact: true })).toBeVisible();
  await filter.getByRole('button', { name: /^全部/ }).click();
  await expect(items.getByRole('listitem')).toHaveCount(6);
  expect(await page.evaluate(() => (window as any).pluginsHarness.inspectCalls)).toContain('fixture@market');
});

