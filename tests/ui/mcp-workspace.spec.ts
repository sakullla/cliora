import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { openCli } from './cli-switcher';

type Call = { command: string; args: any };

/** One managed CLI (Codex) with the MCP tab open. Native writes are supported and every IPC is recorded. */
async function install(page: Page, options: { failList?: boolean; external?: boolean; sourceIssue?: boolean; credentials?: boolean } = {}) {
  await page.addInitScript((settings: { failList: boolean; external: boolean; sourceIssue: boolean; credentials: boolean }) => {
    const state = {
      entries: [
        { name: 'server-one', transport: 'stdio', command: 'npx', args: ['-y', 'server-one'], cwd: '', url: '', env: {}, headers: {}, inLibrary: true, enabled: true, protectedValues: false },
        { name: 'remote-service', transport: 'http', command: '', args: [], cwd: '', url: 'https://example.test/mcp', env: {}, headers: {}, inLibrary: false, enabled: false, protectedValues: false },
        { name: 'vault', transport: 'stdio', command: 'uvx', args: ['vault'], cwd: '', url: '', env: { API_TOKEN: 'secret-token' }, headers: {}, inLibrary: false, enabled: true, protectedValues: true },
        ...(settings.external ? [{ name: 'github', transport: 'http', command: '', args: [], cwd: '', url: 'https://api.githubcopilot.com/mcp/', env: {}, headers: {}, inLibrary: false, enabled: false, protectedValues: false, source: 'Claude Code', readOnly: true, switchable: true, detail: '只读来源 · /home/me/.claude/mcp.json', issue: null }] : []),
      ],
      definitions: [{ id: 'mcp-1', name: 'server-one', transport: 'stdio', command: 'npx', args: ['-y', 'server-one'], cwd: '', url: '', env: {}, headers: {}, inLibrary: true, version: 3 }],
      calls: [] as Call[],
      failList: settings.failList,
      sourceIssue: settings.sourceIssue,
      conflict: false,
    };
    if (settings.credentials) {
      state.entries[0].args = ['-y', 'server-one', '--api-key', 'canary-one', '--token=canary-two'];
      state.entries[0].env = { PGPASSWORD: 'canary-five', API_KEYS: 'canary-six', TOKEN2: 'canary-seven', REGION: 'eu-demo' } as any;
      state.entries[1].headers = { AuthTokens: 'canary-eight', Cookie: 'a=canary-nine', 'X-Region': 'eu-demo' } as any;
      state.entries[1].url = 'https://user:canary-three@example.test/mcp?token=canary-four&team=orchard';
    }
    Object.assign(window, { isTauri: true, __mcp: state, __TAURI_INTERNALS__: { invoke: async (command: string, args: any = {}) => {
      state.calls.push({ command, args });
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
      if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], nativeConfig: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
      if (command === 'list_projects') return [];
      if (command === 'get_registered_tool_workspace') return {
        probe: { tool: 'codex', selectedPath: '/fixture/codex', installations: [], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [] },
        profiles: [], common: null, binding: null, effectiveContextId: 'ctx-1', nativeContextError: null, snapshots: [], recoveryNeeded: [], customPath: null,
      };
      if (command === 'list_mcp_definitions') return state.definitions;
      if (command === 'list_mcp_placements') return [];
      if (command === 'get_managed_mcp_enabled') return null;
      if (command === 'list_native_mcp') {
        if (state.failList) throw new Error('codex 配置文件无法读取');
        return state.sourceIssue
          ? { entries: state.entries, issues: [{ kind: 'mcp_source', source: 'Claude Code', path: '/home/me/.claude.json', message: 'Claude Code · /home/me/.claude.json：JSON 无法解析' }] }
          : { entries: state.entries, issues: [] };
      }
      // The preview never decides the write; it only reports what the target currently holds.
      if (command === 'preview_mcp_draft') {
        const definition = { ...args.draft, id: args.draft.id ?? 'mcp-candidate', version: (args.draft.expectedVersion ?? 0) + 1 };
        const targets = args.targets.map((target: any) => ({
          ...target, operation: 'write', status: state.conflict ? 'conflict' : 'ready',
          detail: state.conflict ? '同名原生 MCP 未受当前资料库管理，请比较后确认' : '将创建 CLI 原生条目',
          path: '/fixture/codex.toml', baselineHash: state.conflict ? 'hash-old' : 'hash-new', previewToken: 'token-1',
          existing: state.conflict ? { command: 'old-command' } : null, proposed: { command: args.draft.command || args.draft.url },
        }));
        return { draft: args.draft, definition, targets };
      }
      if (command === 'commit_mcp_draft') {
        const definition = { ...args.draft, id: args.draft.id ?? 'mcp-candidate', version: (args.draft.expectedVersion ?? 0) + 1 };
        state.definitions = [...state.definitions.filter((item: any) => item.id !== definition.id), definition];
        return { definition, targets: args.targets.map((target: any) => ({ ...target, operation: 'write', status: 'written', detail: '已写入', path: '/fixture/codex.toml', baselineHash: 'hash-new', previewToken: 'token-1' })) };
      }
      if (command === 'remove_native_mcp') return null;
      if (command === 'set_external_mcp_enabled') {
        state.entries = state.entries.map((entry: any) => entry.name === args.name ? { ...entry, enabled: args.enabled } : entry);
        return null;
      }
      if (command === 'delete_mcp_definition') return null;
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command.startsWith('plugin:event|')) return 1;
      throw new Error(`Unexpected IPC: ${command}`);
    } } });
  }, { failList: options.failList === true, external: options.external === true, sourceIssue: options.sourceIssue === true, credentials: options.credentials === true });
  await page.goto('/');
  await openCli(page, 'Codex');
  await page.getByRole('tab', { name: 'MCP', exact: true }).click();
}

const list = (page: Page) => page.getByRole('list', { name: 'MCP 服务器' });
const row = (page: Page, name: string) => page.getByRole('button', { name: `查看 ${name}` });
const card = (page: Page, name: string) => page.getByRole('article', { name });
const calls = (page: Page) => page.evaluate(() => (window as any).__mcp.calls as Call[]);
const lastCall = async (page: Page, command: string) => (await calls(page)).filter(call => call.command === command).at(-1);

test('saving a draft previews the current CLI target and writes only after confirmation', async ({ page }) => {
  await install(page);
  await row(page, 'server-one').click();
  const detail = card(page, 'server-one');
  await detail.getByRole('button', { name: '编辑', exact: true }).click();
  await detail.getByRole('textbox', { name: '参数，每行一项 第 1 行' }).fill('server-one@2.0.0');
  await detail.getByRole('button', { name: '保存', exact: true }).click();

  const preview = detail.getByRole('group', { name: 'MCP 写入预览' });
  await expect(preview).toBeVisible();
  await expect(preview).toContainText('确认候选内容与写入结果');
  await expect(preview).toContainText('将创建 CLI 原生条目');
  // The preview is not a write.
  expect((await calls(page)).filter(call => call.command === 'commit_mcp_draft')).toEqual([]);
  const previewCall = await lastCall(page, 'preview_mcp_draft');
  expect(previewCall.args.draft).toEqual(expect.objectContaining({ name: 'server-one', args: ['server-one@2.0.0', 'server-one'], inLibrary: true }));
  expect(previewCall.args.targets).toEqual([expect.objectContaining({ toolId: 'codex', scope: 'global', projectPath: null, contextId: 'ctx-1', enabled: true })]);

  await detail.getByRole('button', { name: '确认写入当前 CLI' }).click();
  const commit = await lastCall(page, 'commit_mcp_draft');
  expect(commit.args.draft).toEqual(expect.objectContaining({ name: 'server-one', args: ['server-one@2.0.0', 'server-one'] }));
  expect(commit.args.targets).toEqual([expect.objectContaining({ toolId: 'codex', scope: 'global', contextId: 'ctx-1', enabled: true, baselineHash: 'hash-new', previewToken: 'token-1', allowReplace: false })]);
  // The written entry returns to reading, with the saved command.
  await expect(detail.getByRole('region', { name: 'MCP 详情' })).toBeVisible();
  await expect(detail).toContainText('server-one@2.0.0');
  await expect(page.getByRole('status').filter({ hasText: '已写入当前工具。' })).toBeVisible();
});

test('the list and the open entry mask credentials in arguments and addresses, and editing keeps them', async ({ page }) => {
  await install(page, { credentials: true });
  await expect(list(page).getByRole('listitem').filter({ hasText: 'server-one' })).toContainText('npx -y server-one --api-key •••••• --token=••••••');
  await expect(list(page).getByRole('listitem').filter({ hasText: 'remote-service' })).toContainText('https://••••••@example.test/mcp?token=••••••&team=orchard');
  const readable = () => page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll('[title], [aria-label]')].map(node => `${node.getAttribute('title')} ${node.getAttribute('aria-label')}`)].join('\n'));
  expect(await readable()).not.toContain('canary');
  const search = page.locator('[data-document-shell] [data-page-search]');
  await search.fill('canary');
  await expect(page.locator('[data-resources] button')).toHaveCount(0);
  await search.fill('orchard remote');
  await expect(row(page, 'remote-service').locator('mark')).toHaveText(['remote', 'orchard']);
  await search.press('Escape');
  await row(page, 'remote-service').click();
  await expect(card(page, 'remote-service')).toContainText('team=orchard');
  expect(await readable()).not.toContain('canary');
  await row(page, 'server-one').click();
  await expect(card(page, 'server-one')).toContainText('--api-key');
  expect(await readable()).not.toContain('canary');
  await card(page, 'server-one').getByRole('button', { name: '编辑', exact: true }).click();
  await expect.poll(() => card(page, 'server-one').locator('input, textarea').evaluateAll(fields => fields.map(field => (field as HTMLInputElement).value).join('\n'))).toContain('canary-one');
});

