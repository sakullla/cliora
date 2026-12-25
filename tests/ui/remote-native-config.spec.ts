import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { readFileSync } from 'node:fs';
import type { RemoteCliProbe } from '../../src/types/remote';

const host = {
  id: 'host-native',
  name: '原生配置主机',
  host: '203.0.113.10',
  port: 22,
  user: 'root',
  authMethod: 'key',
  identityFile: '',
  sshConfig: null,
  defaultPath: '/src/project',
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
};

// Rust commands::tests verifies this fixture comes from the real serialized
// dependency/127 failure decoder used by probe_remote_cli.
const missingProbe: RemoteCliProbe = JSON.parse(readFileSync('tests/fixtures/remote-probe-missing.json', 'utf8'));

const settings = '{"theme":"dark","env":{"ANTHROPIC_BASE_URL":"https://gateway.example.test"}}';

async function install(page: Page, options: { probe?: RemoteCliProbe; probeFailure?: Record<string, unknown> } = {}) {
  await page.addInitScript(({ host, settings, options }) => {
    localStorage.setItem('cliora:remote-target', host.id);
    const calls: Array<Record<string, unknown>> = [];
    const probeState = { probe: options.probe ?? null, failure: options.probeFailure ?? null, calls: 0 };
    const storeState = {
      profileName: '网关',
      delayStore: false,
      saveError: null as unknown,
      offset: 0,
      imported: [] as string[],
      delayResource: false,
      agentTitle: 'remote-reviewer',
      pluginName: 'remote-kit',
      pluginEnabled: true,
      pluginFailure: false,
      resourceCalls: [] as Array<{ kind: string; refresh?: boolean }>,
    };
    const realNow = Date.now;
    Date.now = () => realNow() + storeState.offset;
    let releaseStore = () => {};
    let releaseResource = () => {};
    const makeProfile = () => ({
      id: 'remote-profile',
      tool: 'claude_code',
      name: storeState.profileName,
      version: 1,
      revision: 'rev',
      inheritCommon: false,
      files: { settings },
      suppressed: {},
      connection: { providerId: 'gateway', baseUrl: 'https://gateway.example.test', interfaceFormat: 'anthropic_messages', model: 'claude-sonnet', secretRef: null, authEnvVar: null },
      nativeCredentials: {},
    });
    const pluginRoot = '/root/.claude/plugins/remote-kit';
    const pluginAgent = `${pluginRoot}/agents/reviewer.md`;
    const pluginSnapshot = () => ({
      target: { toolId: 'claude_code', scope: 'global', projectPath: null, contextId: null },
      capability: { version: '2.1.287', sources: 'plugin@marketplace', actions: ['install', 'update', 'enable', 'disable', 'uninstall'], project: true, detail: '' },
      entries: [{
        id: 'remote-plugin@market', name: storeState.pluginName, source: 'remote-plugin@market',
        scope: 'user', state: 'installed_load_unknown', enabled: storeState.pluginEnabled,
        readOnly: false, policy: 'AVAILABLE', version: '1.0.0', root: pluginRoot, resources: [],
      }],
      baseline: storeState.pluginEnabled ? 'remote-enabled' : 'remote-disabled', detail: '',
    });
    Object.assign(window, {
      isTauri: true,
      __remoteConfigCalls: calls,
      __remoteProbeState: probeState,
      __remoteStoreState: storeState,
      __releaseRemoteStore: () => { storeState.delayStore = false; releaseStore(); },
      __releaseRemoteResource: () => { storeState.delayResource = false; releaseResource(); },
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (['save_remote_tool_store', 'get_remote_tool_store', 'begin_configuration_draft', 'inspect_remote_plugin', 'operate_remote_plugin', 'discover_remote_native_logins', 'inspect_native_plugin', 'read_native_plugin_file', 'operate_native_plugin', 'discover_native_logins'].includes(command)) {
            calls.push({ command, args });
          }
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['claude_code'], theme: 'light', remote_ssh_enabled: true }, tools: [{ id: 'claude_code', name: 'Claude Code', installation: 'not_checked', configuration: 'not_checked' }] };
          if (command === 'list_cli_adapters') return {
            registered: [{
              id: 'claude_code',
              name: 'Claude Code',
              interfaceFormats: ['anthropic_messages'],
              yoloAvailable: true,
              resumeLatestAvailable: false,
              projectModelOverride: false,
              launchForm: 'terminal',
              nativeConfig: { state: 'available', reason: '' },
              launch: { state: 'available', reason: '' },
              resume: { state: 'available', reason: '' },
              resources: { state: 'available', reason: '' },
              history: { state: 'available', reason: '' },
              management: { accounts: true, mcp: true, skills: true, agents: true, plugins: true, projectPlugins: true, rules: { global: true, project: true } },
              remote: { accounts: { state: 'supported', reason: '' } },
              remoteNativeFiles: [
                { role: 'settings', relative: '.claude/settings.json', format: 'json', scope: 'global' },
                { role: 'settings', relative: '.claude/settings.json', format: 'json', scope: 'project' },
                { role: 'local_settings', relative: '.claude/settings.local.json', format: 'json', scope: 'project' },
              ],
            }],
            managedIds: ['claude_code'],
            preservedUnknown: [],
          };
          if (command === 'list_remote_targets') return [host];
          if (command === 'probe_remote_cli') {
            probeState.calls++;
            if (probeState.failure) throw probeState.failure;
            return probeState.probe ?? { targetId: host.id, toolId: 'claude_code', executable: 'claude', installed: true, version: '2.1.314', detail: null };
          }
          if (command === 'get_remote_tool_store') {
            if (storeState.delayStore) await new Promise<void>(resolve => { releaseStore = resolve; });
            return { profiles: [makeProfile()], common: null, currentFiles: { settings } };
          }
          if (command === 'get_remote_resource_store') {
            const kind = String(args.kind ?? '');
            const op = (args.operation ?? {}) as { refresh?: boolean };
            storeState.resourceCalls.push({ kind, refresh: op.refresh });
            if (storeState.delayResource) await new Promise<void>(resolve => { releaseResource = resolve; });
            if (kind === 'agents') {
              return {
                snapshot: {
                  target: { toolId: 'claude_code', scope: 'global', projectPath: null, contextId: null },
                  capability: { version: 'remote', supported: true, format: 'markdown', detail: '远程', template: '# reviewer\n' },
                  entries: [{
                    id: 'remote:reviewer',
                    name: storeState.agentTitle,
                    description: '远端代码审查',
                    path: '/root/.claude/agents/reviewer.md',
                    format: 'markdown',
                    content: '# reviewer\nInspect changes.',
                    enabled: true,
                    readOnly: false,
                    builtin: false,
                    owner: 'remote',
                    detail: '',
                  }],
                  baseline: 'remote',
                  detail: '',
                },
              };
            }
            if (kind === 'plugins') {
              return { snapshot: pluginSnapshot() };
            }
            return {};
          }
          if (command === 'inspect_remote_plugin') {
            if (args.path === pluginAgent) return { path: pluginAgent, content: '# Remote plugin review instructions', format: 'markdown', truncated: false, editable: false };
            return {
              pluginId: args.pluginId, root: pluginRoot, truncated: false,
              manifest: { description: '远端插件说明', author: 'Remote Team', keywords: [] },
              items: [
                { kind: 'agents', name: 'plugin-reviewer', description: '远端审查', path: pluginAgent, location: pluginAgent, format: 'markdown' },
                { kind: 'skills', name: 'fixture-skill', path: `${pluginRoot}/skills/fixture/SKILL.md`, location: `${pluginRoot}/skills/fixture`, format: 'markdown' },
                { kind: 'hooks', name: 'PostToolUse', description: '1', path: `${pluginRoot}/hooks/hooks.json`, location: `${pluginRoot}/hooks/hooks.json`, format: 'json' },
              ],
            };
          }
          if (command === 'operate_remote_plugin') {
            if (storeState.pluginFailure) return { status: 'failed_possible_side_effects', detail: '远端命令失败', snapshot: pluginSnapshot() };
            storeState.pluginEnabled = (args.request as { action: string }).action === 'enable';
            return { status: 'native_command_completed', detail: '远端插件操作已完成', snapshot: pluginSnapshot() };
          }
          if (command === 'discover_remote_native_logins') return {
            toolId: 'claude_code', checkedAt: 1,
            logins: [{ provider: 'claudeai', authKind: 'oauth', state: 'signed_in', identity: { email: 'remote@example.test' }, managedAccountId: null }],
          };
          if (command === 'save_remote_tool_store') {
            if (storeState.saveError) throw storeState.saveError;
            return null;
          }
          if (command === 'plugin:dialog|open') return '/tmp/cliora-remote-agent-x86_64-unknown-linux-musl.tar.gz';
          if (command === 'import_local_remote_agent') {
            storeState.imported.push(String(args.path ?? ''));
            probeState.failure = null;
            return { target: 'x86_64-unknown-linux-musl', version: '0.2.0', protocolVersion: 1, sha256: 'a'.repeat(64), source: 'manual', path: '/cache/agent', verified: true };
          }
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_remote_projects' || command === 'list_projects' || command === 'list_accounts') return [];
          return null;
        },
      },
    });
  }, { host, settings, options });
}

test('remote claude can open and apply the native file in use', async ({ page }) => {
  await install(page);
  await page.goto('/');
  await expect(page.locator('.sidebar-host').getByRole('button', { name: '运行位置：原生配置主机' })).toBeVisible();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await expect(page.getByRole('button', { name: '正在使用的文件' })).toBeVisible();
  const use = page.getByRole('button', { name: '使用', exact: true });
  await expect(use).toBeEnabled();
  await page.getByRole('button', { name: '正在使用的文件' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: '修改正在使用的文件' })).toBeVisible();
  await expect(dialog.getByText('直接填写正在使用的原生配置')).toBeVisible();
  await expect(dialog.getByText('不会改掉正在用的那一份')).toHaveCount(0);
  await dialog.getByRole('button', { name: '关闭' }).click();
  const callsBeforeApply = await page.evaluate(() => (window as unknown as { __remoteConfigCalls: Array<{ command: string }> }).__remoteConfigCalls.length);
  await use.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __remoteConfigCalls: Array<{ command: string; args: { scope?: string; store?: { currentFiles?: Record<string, string> } } }> }).__remoteConfigCalls.filter(call => call.command === 'save_remote_tool_store'))).toEqual([
    expect.objectContaining({
      command: 'save_remote_tool_store',
      args: expect.objectContaining({
        scope: 'global',
        store: expect.objectContaining({ currentFiles: { settings } }),
      }),
    }),
  ]);
  const preWriteReads = await page.evaluate((from) => {
    const all = (window as unknown as { __remoteConfigCalls: Array<{ command: string }> }).__remoteConfigCalls.slice(from);
    const saveIdx = all.findIndex(call => call.command === 'save_remote_tool_store');
    return all.slice(0, saveIdx).filter(call => call.command === 'get_remote_tool_store');
  }, callsBeforeApply);
  expect(preWriteReads).toHaveLength(0);
});


test('confirmed missing remote CLI stays warm on focus and retains installation and configuration', async ({ page }) => {
  await install(page, { probe: missingProbe });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await expect(page.getByRole('button', { name: '安装', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: '网关', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '正在使用的文件' })).toBeVisible();
  await expect(page.getByText('配置读取失败', { exact: true })).toHaveCount(0);
  const before = await page.evaluate(() => (window as unknown as { __remoteProbeState: { calls: number } }).__remoteProbeState.calls);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect(await page.evaluate(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); return (window as unknown as { __remoteProbeState: { calls: number } }).__remoteProbeState.calls; })).toBe(before);
  await expect(page.getByRole('button', { name: '安装', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: '网关', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '正在使用的文件' }).click();
  await expect(page.getByRole('dialog').getByRole('heading', { name: '修改正在使用的文件' })).toBeVisible();
});

test('remote authentication, permission and connection failures stay errors with retry instead of claiming the CLI is missing', async ({ page }) => {
  const failure = (reason: string) => ({
    code: 'remote_error', message: `fixture ${reason} failure`, action: '请按远程操作建议处理。',
    remote: {
      code: `remote_${reason}`, stage: reason, reason, message: `fixture ${reason} failure`,
      action: '检查远程连接后重试。', requestId: null, targetId: host.id, targetRevision: host.updatedAt,
      outcome: 'failed', retryable: reason === 'connect', exitCode: reason === 'permission' ? 1 : 255,
    },
  });
  const fail = (value: unknown) => page.evaluate((next) => { (window as unknown as { __remoteProbeState: { failure: unknown } }).__remoteProbeState.failure = next; }, value);
  const retry = page.getByRole('button', { name: '重试读取配置', exact: true });
  await install(page, { probeFailure: failure('authentication') });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  for (const [reason, next] of [['authentication', 'permission'], ['permission', 'connect'], ['connect', null]] as const) {
    await expect(page.getByText(`fixture ${reason} failure`, { exact: true })).toBeVisible();
    await expect(retry, reason).toBeVisible();
    await expect(page.getByRole('button', { name: '安装', exact: true }), reason).toHaveCount(0);
    await fail(next && failure(next));
    await retry.click();
    await expect(page.getByText(`fixture ${reason} failure`, { exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: '正在使用的文件' })).toBeVisible();
  await expect(page.getByRole('button', { name: '网关', exact: true })).toBeVisible();
});

test('remote tool workspace uses SWR after TTL expiry and surfaces inline agent_download_failed recovery', async ({ page }) => {
  await install(page);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '工具' }).click();
  await expect(page.getByRole('button', { name: '网关', exact: true })).toBeVisible();

  await page.evaluate(() => {
    const state = (window as unknown as { __remoteStoreState: { profileName: string; delayStore: boolean; offset: number } }).__remoteStoreState;
    state.offset = 31_000;
    state.profileName = '网关-v2';
    state.delayStore = true;
  });
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await nav.getByRole('button', { name: '工具', exact: true }).click();
  await expect(page.getByRole('button', { name: '网关', exact: true })).toBeVisible();
  await expect(page.locator('[data-remote-revalidating="true"]')).toBeVisible();
  await page.evaluate(() => (window as unknown as { __releaseRemoteStore: () => void }).__releaseRemoteStore());
  await expect(page.getByRole('button', { name: '网关-v2', exact: true })).toBeVisible();
  await expect(page.locator('[data-remote-revalidating="true"]')).toHaveCount(0);

  // Applying a profile when remote CAS rejects still surfaces the conflict without issuing a pre-write fresh read.
  const readsBeforeConflict = await page.evaluate(() => (window as unknown as { __remoteConfigCalls: Array<{ command: string }> }).__remoteConfigCalls.filter(call => call.command === 'get_remote_tool_store').length);
  await page.evaluate(() => {
    (window as unknown as { __remoteStoreState: { saveError: unknown } }).__remoteStoreState.saveError = { message: 'fixture CAS conflict on tool store' };
  });
  await page.getByRole('button', { name: '使用', exact: true }).click();
  await expect(page.getByText('fixture CAS conflict on tool store', { exact: false })).toBeVisible();
  const readsAfterConflict = await page.evaluate(() => (window as unknown as { __remoteConfigCalls: Array<{ command: string }> }).__remoteConfigCalls.filter(call => call.command === 'get_remote_tool_store').length);
  expect(readsAfterConflict).toBe(readsBeforeConflict);
});

test('remote tool workspace renders agent_download_failed inline recovery and recovers after local import', async ({ page }) => {
  await install(page, {
    probeFailure: {
      code: 'remote_error',
      message: 'release download timeout',
      remote: {
        code: 'remote_agent_download_failed',
        stage: 'agent_download_failed',
        reason: 'agent_download_failed',
        message: 'release download timeout',
        action: '请重试下载或手动导入本地 Agent。',
        agentTarget: 'x86_64-unknown-linux-musl',
        releaseUrl: 'https://github.com/example/cliora/releases/latest',
        outcome: 'failed',
        retryable: true,
      },
    },
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  const recovery = page.locator('[data-agent-recovery="agent_download_failed"]');
  await expect(recovery).toBeVisible();
  await expect(recovery.getByRole('button', { name: '重试下载', exact: true })).toBeVisible();
  await expect(recovery.getByRole('button', { name: '手动导入本地 Agent', exact: true })).toBeVisible();
  await expect(recovery.getByRole('button', { name: '打开 Release 下载页', exact: true })).toBeVisible();
  await recovery.getByRole('button', { name: '手动导入本地 Agent', exact: true }).click();
  await expect(page.getByRole('button', { name: '网关', exact: true })).toBeVisible();
  await expect(recovery).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __remoteStoreState: { imported: string[] } }).__remoteStoreState.imported)).toEqual(['/tmp/cliora-remote-agent-x86_64-unknown-linux-musl.tar.gz']);
});

test('remote Agents and Plugins tabs preserve selection across page switches, avoid false cancel alerts, and revalidate once via SWR', async ({ page }) => {
  await install(page);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '工具' }).click();
  await expect(page.getByRole('button', { name: '网关', exact: true })).toBeVisible();

  // Agents tab: open an Agent document, leave Tools, advance past TTL, return and verify SWR + preserved selection.
  await page.locator('#tools-tab-agents').click();
  const agentsPanel = page.locator('#tools-panel-agents');
  await expect(agentsPanel.getByRole('button', { name: /remote-reviewer/ })).toBeVisible();
  await agentsPanel.getByRole('button', { name: /remote-reviewer/ }).click();
  await expect(agentsPanel.getByRole('article', { name: 'remote-reviewer' })).toBeVisible();

  const agentCallsBeforeLeave = await page.evaluate(() => (window as any).__remoteStoreState.resourceCalls.filter((c: any) => c.kind === 'agents').length);
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  // Leaving the page must not fire a new read or raise a cancellation alert.
  expect(await page.evaluate(() => (window as any).__remoteStoreState.resourceCalls.filter((c: any) => c.kind === 'agents').length)).toBe(agentCallsBeforeLeave);

  await page.evaluate(() => {
    const state = (window as any).__remoteStoreState;
    state.offset += 31_000;
    state.agentTitle = 'remote-reviewer-v2';
    state.delayResource = true;
  });
  await nav.getByRole('button', { name: '工具', exact: true }).click();
  await expect(agentsPanel.locator('[role="alert"]')).toHaveCount(0);
  await expect(agentsPanel.getByRole('button', { name: /remote-reviewer/ })).toBeVisible();
  await expect(agentsPanel.getByRole('article', { name: 'remote-reviewer' })).toBeVisible();
  await expect(agentsPanel.locator('[data-remote-revalidating="true"]')).toBeVisible();
  // Exactly one background revalidation call (no duplicate fetch from a second visibility effect).
  expect(await page.evaluate(() => (window as any).__remoteStoreState.resourceCalls.filter((c: any) => c.kind === 'agents').length)).toBe(agentCallsBeforeLeave + 1);
  await page.evaluate(() => (window as any).__releaseRemoteResource());
  await expect(agentsPanel.getByRole('button', { name: /remote-reviewer-v2/ })).toBeVisible();
  await expect(agentsPanel.locator('[data-remote-revalidating="true"]')).toHaveCount(0);

  // Plugins tab: select a plugin, leave Tools, advance past TTL, return and verify SWR + preserved selection.
  await page.locator('#tools-tab-plugins').click();
  const pluginsPanel = page.locator('#tools-panel-plugins');
  await expect(pluginsPanel.getByRole('button', { name: /remote-kit/ })).toBeVisible();
  await pluginsPanel.getByRole('button', { name: /remote-kit/ }).click();
  await expect(pluginsPanel.getByRole('button', { name: /remote-kit/ })).toHaveAttribute('aria-current', 'true');

  const pluginCallsBeforeLeave = await page.evaluate(() => (window as any).__remoteStoreState.resourceCalls.filter((c: any) => c.kind === 'plugins').length);
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  expect(await page.evaluate(() => (window as any).__remoteStoreState.resourceCalls.filter((c: any) => c.kind === 'plugins').length)).toBe(pluginCallsBeforeLeave);

  await page.evaluate(() => {
    const state = (window as any).__remoteStoreState;
    state.offset += 31_000;
    state.pluginName = 'remote-kit-v2';
    state.delayResource = true;
  });
  await nav.getByRole('button', { name: '工具', exact: true }).click();
  await expect(pluginsPanel.locator('[role="alert"]')).toHaveCount(0);
  await expect(pluginsPanel.getByRole('button', { name: /remote-kit/ })).toBeVisible();
  await expect(pluginsPanel.getByRole('button', { name: /remote-kit/ })).toHaveAttribute('aria-current', 'true');
  await expect(pluginsPanel.locator('[data-remote-revalidating="true"]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__remoteStoreState.resourceCalls.filter((c: any) => c.kind === 'plugins').length)).toBe(pluginCallsBeforeLeave + 1);
  await page.evaluate(() => (window as any).__releaseRemoteResource());
  await expect(pluginsPanel.getByRole('button', { name: /remote-kit-v2/ })).toBeVisible();
  await expect(pluginsPanel.locator('[data-remote-revalidating="true"]')).toHaveCount(0);
});

test('remote Claude plugins and native sign-in use the selected host', async ({ page }) => {
  await install(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await page.locator('#tools-tab-plugins').click();
  const plugins = page.locator('#tools-panel-plugins');
  await expect(plugins.getByRole('button', { name: '安装新插件' })).toBeEnabled();
  await plugins.getByRole('button', { name: /remote-kit/ }).click();
  const details = plugins.getByRole('article', { name: '插件详情' });
  await expect(details.getByText('远端插件说明')).toBeVisible();
  await expect(details.getByText('Remote Team')).toBeVisible();
  await expect(details.getByText('fixture-skill')).toBeVisible();
  await expect(details.getByText('PostToolUse')).toBeVisible();
  await details.getByRole('button', { name: /plugin-reviewer/ }).click();
  await expect(plugins.getByText('Remote plugin review instructions')).toBeVisible();
  await expect(plugins.getByRole('button', { name: '在文件夹中显示' })).toHaveCount(0);
  await plugins.getByRole('button', { name: '返回插件' }).click();
  await details.getByRole('button', { name: '禁用', exact: true }).click();
  await expect(details.getByRole('button', { name: '启用', exact: true })).toBeEnabled();
  await page.evaluate(() => { (window as any).__remoteStoreState.pluginFailure = true; });
  await details.getByRole('button', { name: '启用', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('远端命令失败');
  await expect(details.getByRole('button', { name: '启用', exact: true })).toBeEnabled();

  await page.locator('#tools-tab-accounts').click();
  await expect(page.locator('#tools-panel-accounts').getByText('remote@example.test')).toBeVisible();
  const calls = await page.evaluate(() => (window as any).__remoteConfigCalls);
  expect(calls.filter((call: any) => call.command === 'operate_remote_plugin')).toMatchObject([
    { args: { targetId: host.id, request: { target: { scope: 'global', contextId: null }, action: 'disable', source: 'remote-plugin@market', baseline: 'remote-enabled' } } },
    { args: { targetId: host.id, request: { action: 'enable', baseline: 'remote-disabled' } } },
  ]);
  expect(calls).toEqual(expect.arrayContaining([
    expect.objectContaining({ command: 'inspect_remote_plugin', args: expect.objectContaining({ targetId: host.id, path: expect.stringContaining('/agents/reviewer.md') }) }),
    expect.objectContaining({ command: 'discover_remote_native_logins', args: expect.objectContaining({ targetId: host.id, toolId: 'claude_code' }) }),
  ]));
  expect(calls.some((call: any) => ['inspect_native_plugin', 'read_native_plugin_file', 'operate_native_plugin', 'discover_native_logins'].includes(call.command))).toBe(false);
});
