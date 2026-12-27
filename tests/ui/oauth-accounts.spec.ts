import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import path from 'node:path';
import { installConfigurationProtocol } from './configuration-workspace-fixture';

async function setup(page: Page, inherited = false) {
  await page.addInitScript((inherited) => {
    const account = (id: string, label: string) => ({ id, label, toolId: 'codex', provider: 'openai', version: 1, state: 'signed_in', identity: { subject: id, email: `${id}@example.test`, plan: 'Plus', source: 'mock' }, context: { id: `ctx-${id}` }, retiredContexts: [], pendingLogin: null, detail: null, checkedAt: null });
    const harness = { nativeFailure: '', nativeSnapshot: { toolId: 'codex', checkedAt: 1790992800, logins: [{ provider: 'chatgpt', authKind: 'oauth', state: 'signed_in', identity: { subject: 'native', email: 'native@example.test', plan: 'plus', source: 'native' }, detail: '原生本地登录，未在线核验。', managedAccountId: null }] }, skillEnabled: true, accounts: [account('a', '工作账号'), account('b', '个人账号')], profiles: [] as any[], queries: [] as any[], binding: null as any, impacts: {} as Record<string, any>, impactFailure: '', applyFailure: '', calls: [] as { command: string; args: any }[] };
    Object.assign(window, { isTauri: true, oauthHarness: harness, __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
      harness.calls.push({ command, args });
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
      if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'], login: { hint: '原生登录' } }], managedIds: ['codex'], preservedUnknown: [] };
      if (inherited && command === 'list_projects') return [{ id: 'project', name: '继承项目', path: '/tmp/project', available: true, selectedProfiles: {}, appliedProfiles: {} }];
      if (inherited && command === 'read_registered_native_file_for_edit') return 'model = \"before\"';
      if (inherited && command === 'save_registered_native_file') {
        if (args.expectedContextId !== 'ctx-a') throw { message: '账号上下文错误' };
        return { status: 'written_for_next_session', changedFiles: [] };
      }
      if (inherited && command === 'list_native_mcp') {
        if (args.target.contextId !== 'ctx-a') throw { message: 'MCP 上下文错误' };
        return [{ name: 'project-server', command: 'node', args: [], env: {}, headers: {}, transport: 'stdio', enabled: true }];
      }
      if (inherited && command === 'list_skill_packages') return [{ id: 'skill', name: 'project-skill', description: 'fixture', fileCount: 1, source: '/tmp/fixtures/project-skill', digest: 'fixture-digest', compatibility: null, inLibrary: true, updatedAt: 1 }];
      if (inherited && command === 'scan_native_skills') return [{ name: 'project-skill', packageId: 'skill', state: 'managed', path: '/tmp/project/.agents/skills/project-skill', description: 'fixture' }];
      if (inherited && command === 'list_skill_installations') return [{ packageId: 'skill', toolId: 'codex', scope: 'project', projectPath: '/tmp/project', contextId: null, state: 'current', targetPath: '/tmp/project/.agents/skills/project-skill' }];
      if (command === 'list_skill_recovery_issues') return [];
      if (inherited && command === 'get_skill_enabled') return harness.skillEnabled;
      if (inherited && command === 'set_skill_enabled') { if (args.expectedContextId !== 'ctx-a') throw { message: 'Skill 上下文错误' }; harness.skillEnabled = args.enabled; return null; }
      if (command === 'list_usage_queries') return structuredClone(harness.queries);
      if (['list_projects', 'list_usage_cache', 'list_mcp_definitions', 'list_skill_packages'].includes(command)) return [];
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command.startsWith('plugin:event|')) return 1;
      if (command === 'list_accounts') return structuredClone(harness.accounts);
      if (command === 'account_impact') {
        if (harness.impactFailure) throw { message: harness.impactFailure };
        const account = harness.accounts.find(item => item.id === args.id)!;
        return structuredClone(harness.impacts[args.id] ?? { accountId: account.id, accountVersion: account.version, toolId: 'codex', currentContextId: account.context?.id ?? null, profiles: [], scopes: [], usageReferences: [], contexts: [] });
      }
      if (command === 'discover_native_logins') { if (harness.nativeFailure) throw { message: harness.nativeFailure }; return structuredClone(harness.nativeSnapshot); }
      if (command === 'account_capabilities') return [{ toolId: 'codex', provider: 'openai', version: '0.160.0', browserLink: (harness as any).browserLink ?? false, managedLogin: (harness as any).managedLogin ?? true, importNative: true, methods: (harness as any).managedLogin === false ? [] : ['browser', 'device'], reason: (harness as any).reason ?? '使用原生登录，在独立目录完成身份核验。', identitySource: 'mock', refreshOwner: 'native_cli', acceptance: 'mock only' }];
      if (command === 'create_account') { const value = { ...account('new', args.label), state: 'signed_out', identity: null, context: null }; harness.accounts.push(value as any); return value; }
      if (command === 'reapply_account_profile') {
        if (harness.applyFailure) throw { message: harness.applyFailure };
        const value = harness.impacts[args.request.accountId];
        const target = value.scopes.find((scope: any) => scope.reapplyRequest?.expectedBindingFingerprint === args.request.expectedBindingFingerprint);
        if (!target) throw { message: '账号或范围关联已变化，请刷新后重试' };
        const refreshedAccount = harness.accounts.find(item => item.id === args.request.accountId)!; refreshedAccount.version++; value.accountVersion = refreshedAccount.version;
        target.contextKind = 'current'; target.contextId = value.currentContextId; target.needsReapply = false; target.canReapply = false; target.reapplyRequest = null;
        return { transactionId: 'guarded-mock', changedFiles: [], status: 'written_for_next_session' };
      }
      if (command === 'delete_account') {
        const references = harness.impacts[args.id];
        if (references && (references.profiles.length || references.scopes.length || references.usageReferences.length)) throw { message: '账号仍被配置、范围或额度引用，请先解除关联' };
        const value = harness.accounts.find(item => item.id === args.id); if (value?.version !== args.expectedVersion) throw { message: '账号已发生变化，请重新读取' }; harness.accounts = harness.accounts.filter(item => item.id !== args.id); return null; }
      if (command === 'adopt_native_account') { if (args.toolId !== 'codex') throw { message: '原生账号工具错误' }; const value = account('adopted', args.label); harness.accounts.push(value); return value; }
      if (['start_account_login', 'cancel_account_login', 'logout_account', 'check_account', 'rename_account'].includes(command)) {
        const value: any = harness.accounts.find(item => item.id === args.id); value.version++;
        if (command === 'start_account_login') { value.state = 'pending'; value.pendingLogin = { id: 'attempt-1', expiresAt: 1999999999, operation: 'login' }; }
        if (command === 'cancel_account_login') { value.state = 'signed_out'; value.pendingLogin = null; }
        if (command === 'logout_account') { value.state = 'signed_out'; value.pendingLogin = null; }
        if (command === 'rename_account') value.label = args.label;
        return value;
      }
      if (command === 'get_registered_tool_workspace') return { probe: { tool: 'codex', selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '0.160.0', status: 'available', source: 'npm_shim', detail: null }], nativeFiles: [{ role: 'settings', path: 'C:/fixture/config.toml', format: 'toml', writable: true, sensitive: false }], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [], dependencies: [], installUrl: 'https://developers.openai.com/codex/cli', upgradeHint: '', installCommand: null, upgradeCommand: null, nativeInstallCommand: null }, profiles: harness.profiles, effectiveContextId: inherited ? 'ctx-a' : harness.binding?.contextId ?? null, binding: harness.binding, snapshots: [{ role: 'settings', text: '', fingerprint: inherited ? 'present' : '', error: null }], common: null, customPath: null, recoveryNeeded: [] };
      if (command === 'prepare_registered_native_import') return { files: args.files, nativeCredentials: {}, migratedSecret: false, inspection: { connection: null, providerId: null, model: null, baseUrl: null, reasoningEffort: null } };
      if (command === 'inspect_registered_native_draft') return { connection: null, providerId: null, model: null, reasoningEffort: null };
      if (command === 'preview_registered_native_profile') return { documents: {}, rendered: {}, sources: {} };
      if (command === 'save_registered_native_profile') { const value = { ...args.profile, id: args.profile.id || 'profile-1', version: args.profile.version + 1 }; harness.profiles = [value]; return value; }
      if (command === 'apply_registered_native_profile') { const profile = harness.profiles.find(item => item.id === args.profileId); harness.binding = { scopeKey: 'global', tool: 'codex', profileId: profile.id, profileVersion: profile.version, contextId: `ctx-${profile.authentication.accountId}`, managed: {} }; return { transactionId: 'mock', changedFiles: [], status: 'written_for_next_session' }; }
      return null;
    } } });
  }, inherited);
  await installConfigurationProtocol(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
}

test('native sign-in stays a read-only snapshot beside managed accounts', async ({ page }) => {
  await setup(page); await page.getByRole('tab', { name: '账号', exact: true }).click();
  const native = page.getByLabel('CLI 原生登录');
  const nativeRow = native.locator('[data-native-login]');
  await expect(nativeRow).toHaveCount(1);
  await expect(native.getByText('只读快照', { exact: true })).toBeVisible();
  await expect(nativeRow.getByText('native@example.test', { exact: true })).toBeVisible();
  await expect(nativeRow.getByText('可在 CLI 默认配置中使用 · 未纳入独立账号管理')).toBeVisible();
  // A native snapshot owns no management or sign-out entry at all.
  await expect(nativeRow.getByRole('button')).toHaveCount(0);
  // The managed record keeps its own identity, state and current action.
  const work = page.getByRole('listitem').filter({ has: page.getByText('工作账号', { exact: true }) });
  await expect(work.getByText('a@example.test · Plus')).toBeVisible();
  await expect(work.locator('[data-state="signed_in"]')).toHaveText('已登录');
  await expect(work.getByRole('button', { name: '重新认证' })).toBeVisible();
  await expect(work.getByRole('button', { name: '检查状态' })).toBeVisible();
  await expect(work.getByRole('button', { name: '重命名' })).toBeVisible();
  await expect(work.getByRole('button', { name: '退出此账号' })).toHaveCount(0);
  const commands = await page.evaluate(() => (window as any).oauthHarness.calls.map((call: any) => call.command));
  expect(commands.filter((command: string) => ['create_account', 'adopt_native_account', 'start_account_login', 'logout_account', 'delete_account'].includes(command))).toEqual([]);
});

test('sign-out and deletion list the real links first and a cancel changes nothing', async ({ page }) => {
  await setup(page); const work = await addImpactFixture(page);
  await work.getByText('管理与关联', { exact: true }).click();
  const impacts = work.getByLabel('工作账号的关联');
  await expect(impacts.getByText('关联工作配置 · 全局', { exact: true })).toBeVisible();
  const danger = work.getByRole('region', { name: '危险操作' });
  await expect(danger.getByText('当前关联：1 个配置 · 2 个使用范围 · 1 个额度查询', { exact: true })).toBeVisible();
  await danger.getByRole('button', { name: '退出此账号' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('关联工作配置');
  await expect(dialog).toContainText('全局（正在使用）');
  await expect(dialog).toContainText('历史项目（历史绑定）');
  await expect(dialog).toContainText('关联工作额度');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  expect(await page.evaluate(() => (window as any).oauthHarness.calls.filter((call: any) => call.command === 'logout_account'))).toEqual([]);
  await expect(work.locator('[data-state="signed_in"]')).toHaveText('已登录');
  await danger.getByRole('button', { name: '删除账号', exact: true }).click();
  await expect(dialog).toContainText('不会退出或撤销授权');
  await expect(dialog).toContainText('关联工作额度');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  expect(await page.evaluate(() => (window as any).oauthHarness.calls.filter((call: any) => call.command === 'delete_account').length)).toBe(0);
  await expect(work.locator('[data-state="signed_in"]')).toHaveText('已登录');
});

test('OAuth profile saves and applies the selected account without an API connection', async ({ page }) => {
  await setup(page); await page.getByRole('button', { name: '新建配置' }).click();
  const dialog = page.getByRole('dialog'); await dialog.getByRole('radio', { name: '选择已管理账号', exact: true }).click();
  await dialog.getByRole('listitem', { name: '个人账号' }).getByRole('button', { name: '选择并返回' }).click(); await dialog.getByLabel('配置名称').fill('个人订阅');
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click(); await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: '使用', exact: true }).first().click();
  await expect.poll(() => page.evaluate(() => (window as any).oauthHarness.binding?.contextId)).toBe('ctx-b');
  const result = await page.evaluate(() => (window as any).oauthHarness);
  expect(result.profiles[0].authentication).toEqual({ kind: 'oauth', accountId: 'b' });
  expect(result.profiles[0].connection).toBeNull(); expect(result.profiles[0].nativeCredentials).toEqual({});
  expect(result.binding.contextId).toBe('ctx-b');
});

async function addImpactFixture(page: Page, official = false) {
  await page.evaluate(official => {
    const fixture = (window as any).oauthHarness;
    fixture.profiles = [{ id: 'work-profile', tool: 'codex', name: '关联工作配置', version: 3, revision: 'profile-revision', authentication: { kind: 'oauth', accountId: 'a' }, inheritCommon: false, files: { settings: '' }, suppressed: {}, connection: null, nativeCredentials: {} }];
    fixture.queries = [{ id: 'work-quota', version: 2, generation: 1, config: { schemaVersion: 1, label: '关联工作额度', site: 'https://quota.example.test', identity: { accountId: 'a', contextId: 'ctx-old', profileId: 'work-profile', subject: 'account', subjectId: null }, program: official ? { kind: 'official', tool: 'codex', adapterVersion: 1 } : { kind: 'javascript', source: 'async function query() {}' }, parameters: {}, targets: [], enabled: true, refreshIntervalSeconds: 0 }, credentials: [] }];
    fixture.impacts.a = {
      accountId: 'a', accountVersion: 1, toolId: 'codex', currentContextId: 'ctx-a',
      contexts: [{ id: 'ctx-a', kind: 'current' }, { id: 'ctx-old', kind: 'retained' }],
      profiles: [{ id: 'work-profile', name: '关联工作配置', toolId: 'codex', version: 3, revision: 'profile-revision' }],
      scopes: [
        { bindingId: 'global-current', toolId: 'codex', profileId: 'work-profile', profileName: '关联工作配置', profileVersion: 3, scope: 'global', projectPath: null, projectName: null, contextId: 'ctx-old', contextKind: 'retained', active: true, needsReapply: true, canReapply: true, reason: '重新认证已完成，请应用新上下文', reapplyRequest: { accountId: 'a', expectedAccountVersion: 1, expectedContextId: 'ctx-a', toolId: 'codex', profileId: 'work-profile', expectedProfileVersion: 3, expectedProfileRevision: 'profile-revision', scope: 'global', projectPath: null, expectedBindingFingerprint: 'global-fingerprint' } },
        { bindingId: 'historical-project', toolId: 'codex', profileId: 'work-profile', profileName: '关联工作配置', profileVersion: 2, scope: 'project', projectPath: '/tmp/previous-project', projectName: '历史项目', contextId: 'ctx-old', contextKind: 'retained', active: false, needsReapply: true, canReapply: false, reason: '该范围已使用其他账号，不提供重新应用', reapplyRequest: null },
      ],
      usageReferences: [{ id: 'work-quota', label: '关联工作额度', version: 2, accountId: 'a', contextId: 'ctx-old', profileId: 'work-profile', contextKind: 'retained', enabled: true, needsRebind: true }],
    };
  }, official);
  await page.getByRole('tab', { name: '账号', exact: true }).click();
  const work = page.getByRole('listitem').filter({ has: page.getByText('工作账号', { exact: true }) });
  await expect(work.getByText('a@example.test · Plus')).toBeVisible();
  return work;
}

