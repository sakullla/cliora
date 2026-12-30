import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

test('Agent search and status filters preserve access to read-only definitions', async ({ page }) => {
  await setup(page);
  await page.getByLabel('搜索 Agent 定义').fill('no-match');
  await expect(page.getByRole('listitem')).toHaveCount(0);
  await expect(page.locator('.empty-state')).toHaveCount(0);
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page.getByText('reviewer', { exact: true })).toBeVisible();
  await page.getByLabel('Agent 状态筛选').selectOption('readonly');
  await expect(page.getByText('reviewer', { exact: true })).toHaveCount(0);
  await expect(page.locator('.empty-state')).toHaveCount(0);
  await page.getByLabel('Agent 状态筛选').selectOption('all');
  await expect(page.getByText('reviewer', { exact: true })).toBeVisible();
});

function row(page: Page, name: string) {
  return page.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
}

async function setup(page: Page, holdScan = false, emptyEntries = false, supported = true, longBody = false, remote = false, typed = false) {
  await page.addInitScript(({ holdScan, emptyEntries, supported, longBody, remote, typed }) => {
    const body = longBody ? Array.from({ length: 80 }, (_, index) => `## Step ${index + 1}\n\nReview code carefully.\n`).join('\n') : 'Review code.\n';
    const entry = { id: 'fixture', name: 'reviewer', description: 'Reviews code', path: remote ? '/root/.claude/agents/reviewer.md' : '/fixture/agents/reviewer.md', format: 'markdown', content: `---\nname: reviewer\ndescription: Reviews code\ntools: Read\ncustom: preserved\n---\n${body}`, enabled: true, readOnly: false, owner: '独立定义', detail: '' };
    const conflicted = { ...entry, id: 'conflicted', name: 'planner', description: 'Plan', path: '/fixture/opencode.json', format: 'json', content: '{"description":"Plan"}', readOnly: true, detail: 'agent 与 agents 同义并存，原生形态冲突；请在原生配置统一为一种形态后再编辑' };
    // Roster-typed rows only exist for adapters that verified launch-selection
    // semantics (antigravity agent.md frontmatter).
    const typedEntries = typed ? [
      { ...entry, id: 'typed-plugin-main', name: 'probe-plugin-main', owner: '插件：fixture@market', readOnly: true, launchable: true },
      { ...entry, id: 'typed-subagent', name: 'probe-subagent', launchable: false, detail: ' · 子代理（不在 --agent 启动名单，仅会话内调用）' },
    ] : [];
    const host = { id: 'agent-host', name: 'Agent fixture', host: 'fixture.invalid', port: 22, user: 'root', authMethod: 'key', enabled: true, createdAt: 1, updatedAt: 1 };
    if (remote) localStorage.setItem('cliora:remote-target', host.id);
    const versions = new Map<string, Record<string, string>>();
    const state = { version: 'old', saves: 0, attempts: [] as string[], calls: [] as any[], entries: emptyEntries ? [] : [entry, { ...entry, id: 'owned', name: 'plugin-agent', owner: '插件：fixture@market', readOnly: true }, conflicted, ...typedEntries], fail: false, releaseScan: null as (() => void) | null };
    const snapshot = (target: any) => ({ target, capability: { version: '2.1.287', supported, format: 'markdown', template: entry.content, detail: supported ? '下一次委派加载' : '此版本未证实统一的原生 agent 定义格式。' }, entries: supported ? state.entries : [], baseline: 'fixture-baseline', detail: supported ? '原生定义管理' : '规则与扩展可在各自入口管理。' });
    Object.assign(window, { isTauri: true, agentsHarness: state, __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
      state.calls.push({ command, args });
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['claude_code'], theme: 'system', remote_ssh_enabled: remote }, tools: [{ id: 'claude_code', name: 'Claude Code' }] };
      if (command === 'list_cli_adapters') return { registered: [{ id: 'claude_code', name: 'Claude Code', interfaceFormats: ['anthropic_messages'], remoteResources: { mcp: null, skillRoot: null, agentRoot: '.claude/agents', agentExtension: 'md' }, login: { hint: '原生登录' } }], managedIds: ['claude_code'], preservedUnknown: [] };
      if (['list_projects', 'list_usage_queries', 'list_usage_cache'].includes(command)) return [];
      if (command === 'list_accounts') return [{ id: 'a1', toolId: 'claude_code', label: 'Fixture account', context: { id: 'ctx-fixture' }, retiredContexts: [] }];
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command.startsWith('plugin:event|')) return 1;
      if (command === 'get_registered_tool_workspace') return { probe: { tool: 'claude_code', selectedPath: 'C:/claude.cmd', installations: [], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['anthropic_messages'], providerPresets: [], dependencies: [] }, profiles: [], effectiveContextId: 'ctx-fixture', binding: null, snapshots: [], common: null, customPath: null, recoveryNeeded: [] };
      if (command === 'list_remote_targets') return remote ? [host] : [];
      if (command === 'probe_remote_cli') return { installed: true, targetId: host.id, toolId: 'claude_code', executable: 'claude', version: 'fixture' };
      if (command === 'get_remote_tool_store') return { profiles: [], common: null, currentFiles: {} };
      if (command === 'get_remote_write_snapshot') return versions.get(args.requestId) ?? {};
      if (command === 'get_remote_resource_store') { versions.set(args.operation.requestId, { [entry.path]: state.version }); return { snapshot: snapshot({ toolId: 'claude_code', scope: 'global', projectPath: null, contextId: null }) }; }
      if (command === 'save_remote_resource_store') {
        const expected = args.operation.expectedFiles[entry.path]; state.attempts.push(expected);
        if (expected !== state.version) throw { message: 'fixture agent version conflict' };
        state.entries = args.value.snapshot.entries; state.version = `saved-${++state.saves}`;
        versions.set(args.operation.requestId, { [entry.path]: state.version }); return null;
      }
      if (command === 'scan_native_agents') { if (holdScan) await new Promise<void>(resolve => { state.releaseScan = resolve; }); return snapshot(args.target); }
      if (command === 'operate_native_agent') {
        const req = args.request;
        if (req.target.contextId !== 'ctx-fixture' || req.baseline !== 'fixture-baseline') throw { message: '目标或基线错误' };
        if (state.fail) throw { message: '定义已被外部修改，请重新扫描；草稿仍保留' };
        if (req.action === 'create') state.entries.push({ ...entry, id: req.name, name: req.name, content: req.content });
        if (req.action === 'save') state.entries.find(item => item.id === req.id)!.content = req.content;
        if (req.action === 'disable' || req.action === 'enable') state.entries.find(item => item.id === req.id)!.enabled = req.action === 'enable';
        if (req.action === 'delete') state.entries = state.entries.filter(item => item.id !== req.id);
        return { transactionId: 'tx-1', changedPaths: ['/fixture/agents/reviewer.md'], restorePath: '/fixture/agents/reviewer.md', detail: '已修改原生定义；现有会话加载未验证', snapshot: snapshot(req.target) };
      }
      if (remote && command.startsWith('list_')) return [];
      return null;
    } } });
  }, { holdScan, emptyEntries, supported, longBody, remote, typed });
  await page.goto('/'); await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await page.getByRole('tab', { name: 'Agents', exact: true }).click();
  if (!holdScan && !emptyEntries && supported) await expect(page.getByText('reviewer', { exact: true })).toBeVisible();
}

test('definition edit import lifecycle keeps context and package ownership', async ({ page }) => {
  await setup(page);
  const agents = page.getByRole('region', { name: '原生 Agent 定义管理' });
  await expect(agents.getByRole('heading', { name: 'Agent 定义', exact: true })).toHaveCount(0);
  await expect(agents.getByText('全局', { exact: true })).toHaveCount(0);
  await expect(agents.getByText('Fixture account')).toBeVisible();
  await expect(row(page, 'reviewer').getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
  await expect(row(page, 'reviewer').getByRole('button', { name: '禁用', exact: true })).toHaveCount(0);
  await expect(row(page, 'reviewer').getByRole('button', { name: '删除', exact: true })).toHaveCount(0);
  await row(page, 'plugin-agent').getByRole('button').click();
  const owned = page.getByRole('article', { name: 'plugin-agent' });
  await expect(owned.getByText('请通过所属插件或组织策略管理')).toBeVisible();
  await expect(owned.getByRole('button', { name: '保存定义' })).toHaveCount(0);
  await expect(owned.getByRole('switch', { name: '启用', exact: true })).toBeDisabled();
  await expect(owned.getByRole('button', { name: '删除', exact: true })).toBeDisabled();
  await row(page, 'reviewer').getByRole('button').click();
  const card = page.getByRole('article', { name: 'reviewer' });
  await expect(page.getByRole('list', { name: 'Agent 定义' })).toBeVisible();
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('textbox', { name: '原生 Agent 定义', exact: true });
  await expect(editor).toContainText('custom: preserved');
  await editor.fill('---\nname: reviewer\ndescription: Updated\ncustom: preserved\n---\nReview carefully.');
  await page.getByLabel('搜索 Agent 定义').fill('plugin-agent');
  await expect(card.getByRole('button', { name: '保存定义' })).toBeEnabled();
  await expect(editor).toContainText('Review carefully.');
  await page.getByLabel('搜索 Agent 定义').press('Escape');
  await page.getByRole('button', { name: '保存定义' }).click();
  await expect(page.getByRole('list', { name: 'Agent 定义' })).toBeVisible();
  await card.getByRole('switch', { name: '启用', exact: true }).click(); await expect(card.getByRole('switch', { name: '启用', exact: true })).toHaveAttribute('aria-checked', 'false');
  await card.getByRole('switch', { name: '启用', exact: true }).click(); await expect(card.getByRole('switch', { name: '启用', exact: true })).toHaveAttribute('aria-checked', 'true');
  await page.getByLabel('导入原生 agent 文件').setInputFiles({ name: 'imported.md', mimeType: 'text/markdown', buffer: Buffer.from('---\nname: imported\ndescription: Imported\n---\nPrompt') });
  await expect(page.getByLabel('Agent 文件名')).toHaveValue('imported'); await page.getByRole('button', { name: '保存定义' }).click();
  await expect(row(page, 'imported')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'imported', exact: true })).toBeVisible();
  await row(page, 'reviewer').getByRole('button').click();
  await page.getByRole('article', { name: 'reviewer' }).getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByText('reviewer', { exact: true })).toHaveCount(0);
  const actions = await page.evaluate(() => (window as any).agentsHarness.calls.filter((c: any) => c.command === 'operate_native_agent').map((c: any) => c.args.request.action));
  expect(actions).toEqual(['save', 'disable', 'enable', 'create', 'delete']);
});

test('external conflict preserves draft and navigating prompts before discarding', { tag: '@integration' }, async ({ page }) => {
  await setup(page);
  await row(page, 'reviewer').getByRole('button').click();
  await page.getByRole('article', { name: 'reviewer' }).getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('textbox', { name: '原生 Agent 定义', exact: true }); await editor.fill('unsaved draft');
  await page.evaluate(() => { (window as any).agentsHarness.fail = true; });
  await page.getByRole('button', { name: '保存定义' }).click(); await expect(page.getByRole('alert')).toContainText('外部修改'); await expect(editor).toContainText('unsaved draft');
  await row(page, 'planner').getByRole('button').click(); await expect(page.getByRole('dialog')).toContainText('尚未保存');
  await page.getByRole('dialog').getByRole('button', { name: '取消' }).click(); await expect(editor).toContainText('unsaved draft');
  await page.getByRole('tab', { name: '配置', exact: true }).click(); await expect(page.getByRole('dialog')).toContainText('尚未保存');
  await page.getByRole('dialog').getByRole('button', { name: '取消' }).click(); await expect(editor).toContainText('unsaved draft');
});

test('an unsupported CLI is marked unavailable and does not offer writes', async ({ page }) => {
  await setup(page, false, false, false);
  const agents = page.getByRole('region', { name: '原生 Agent 定义管理' });
  await expect(agents.getByText('暂不可用')).toBeVisible();
  await expect(agents.locator('.empty-state')).toContainText('此版本未证实统一的原生 agent 定义格式。');
  await expect(agents.getByRole('button', { name: '创建定义' })).toBeDisabled();
  await expect(agents.getByRole('button', { name: '导入定义' })).toBeDisabled();
  await expect(agents.locator('.empty-state').getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('listitem')).toHaveCount(0);
});

