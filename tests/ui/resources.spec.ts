import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

// The library as one list; from about 1100px it stands beside the open entry (library-tags and library-rules cover that).
test.beforeEach(({ page }) => page.setViewportSize({ width: 1104, height: 720 }));

test.beforeEach(async ({ page }) => { await page.addInitScript(installPromptFixtureBridge); });

async function mockResources(page: Page) {
  await page.addInitScript(() => {
    const library: Array<Record<string, unknown>> = [];
    const definitions: Array<Record<string, unknown>> = [];
    const placements: Array<Record<string, unknown>> = [];
    const skillPackages: Array<Record<string, unknown>> = [];
    const nativeSkills: Array<Record<string, unknown>> = [];
    const skillIssues: Array<Record<string, unknown>> = [];
    const writes: unknown[] = [];
    const managed:Record<string,boolean>={};
    const pendingPreviews: Array<() => void> = [];
    Object.assign(window, {
      isTauri: true,
      __resourceWrites: writes,
      __resourceSkillPackages: skillPackages,
      __resourceNativeSkills: nativeSkills,
      __resourceSkillIssues: skillIssues,
      __resourceMcpDefinitions: definitions,
      __resourceMcpPlacements: placements,
      __resourceMcpConflict: false,
      __resourceDeferMcpPreview: false,
      __resourcePendingPreviews: pendingPreviews,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], nativeConfig: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects') return [{ id: 'second-project', name: 'Second project', path: '/tmp/second-project', available: true, preferredTool: 'codex', modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }];
        if (command === 'list_library_items') return library.filter((item) => item.kind === args.kind && (!args.search || `${item.title} ${item.body} ${item.category}`.toLowerCase().includes(String(args.search).toLowerCase())));
        if (command === 'save_library_item') {
          const draft = args.draft;
          const item = { ...draft, id: draft.id ?? `item-${library.length + 1}`, version: (draft.expectedVersion ?? 0) + 1, updatedAt: 1 };
          const index = library.findIndex((old) => old.id === item.id);
          if (index < 0) library.push(item); else library[index] = item;
          return item;
        }
        if (command === 'delete_library_item') {
          const index = library.findIndex((item) => item.id === args.id);
          if (index >= 0) library.splice(index, 1);
          return null;
        }
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '尚未安装' },
            interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null },
          profiles: [], common: null, binding: null, effectiveContextId: null, snapshots: [], recoveryNeeded: [], customPath: null,
        };
        // Match the independent snapshots returned by native IPC.
        if (command === 'list_mcp_definitions') return structuredClone(definitions);
        if (command === 'list_mcp_placements') return structuredClone(placements);
        if (command === 'get_managed_mcp_enabled') return managed[`${args.definitionId}:${args.target.toolId}:${args.target.scope}:${args.target.projectPath}`] ?? null;
        if (command === 'save_mcp_definition') {
          const item = { ...args.draft, id: args.draft.id ?? `mcp-${definitions.length + 1}`, version: (args.draft.expectedVersion ?? 0) + 1 };
          const index = definitions.findIndex((old) => old.id === item.id);
          if (index < 0) definitions.push(item); else definitions[index] = item;
          return item;
        }
        if (command === 'delete_mcp_definition') {
          const index = definitions.findIndex((item) => item.id === args.id && item.version === args.expectedVersion);
          if (index < 0) throw new Error('MCP 定义已被修改或不存在，请重新读取');
          definitions.splice(index, 1);
          return null;
        }
        if (command === 'remove_native_mcp') {
          const index = placements.findIndex((item) => item.toolId === args.target.toolId && item.scope === args.target.scope && item.projectPath === (args.target.projectPath ?? null));
          if (index >= 0) placements.splice(index, 1);
          writes.push({ command, args });
          return null;
        }
        if (command === 'delete_skill_package') {
          const index = skillPackages.findIndex((item) => item.id === args.packageId);
          if (index >= 0) skillPackages.splice(index, 1);
          return null;
        }
        if (command === 'list_native_mcp') return [];
        if (command === 'preview_mcp_targets') {
          const response = args.targets.map((target: Record<string, unknown>) =>
            ({ ...target, status: (window as typeof window & { __resourceMcpConflict: boolean }).__resourceMcpConflict ? 'conflict' : 'ready', detail: (window as typeof window & { __resourceMcpConflict: boolean }).__resourceMcpConflict ? '同名原生 MCP 未受当前资料库管理，请比较后确认' : '将创建 CLI 原生条目', path: '/tmp/config.toml', baselineHash: 'hash-empty', previewToken: 'bound-token', existing: (window as typeof window & { __resourceMcpConflict: boolean }).__resourceMcpConflict ? { command: 'old-command' } : null, proposed: { command: 'npx' } }));
          if ((window as typeof window & { __resourceDeferMcpPreview: boolean }).__resourceDeferMcpPreview) {
            return new Promise((resolve) => { pendingPreviews.push(() => resolve(response)); });
          }
          return response;
        }
        if (command === 'preview_mcp_draft') {
          const definition = { ...args.draft, id: args.draft.id ?? 'candidate-' + (definitions.length + 1), version: (args.draft.expectedVersion ?? 0) + 1 };
          const targets = args.targets.map((target: Record<string, any>) => {
            const operation = target.operation ?? 'write';
            const conflict = (window as typeof window & { __resourceMcpConflict: boolean }).__resourceMcpConflict;
            return { ...target, operation, status: conflict ? 'conflict' : 'ready', detail: operation === 'remove' ? conflict ? '原生条目已被外部修改，请比较后确认' : '将移除当前受管理的原生条目' : '将创建 CLI 原生条目', path: '/tmp/config.toml', baselineHash: operation === 'remove' ? 'hash-remove' : 'hash-empty', previewToken: operation === 'remove' ? 'bound-remove-token' : 'bound-token', existing: operation === 'remove' ? { command: conflict ? 'old-command' : 'npx' } : conflict ? { command: 'old-command' } : null, proposed: operation === 'remove' ? null : { command: args.draft.command || args.draft.url } };
          });
          const response = { draft: args.draft, definition, targets };
          if ((window as typeof window & { __resourceDeferMcpPreview: boolean }).__resourceDeferMcpPreview) {
            return new Promise((resolve) => { pendingPreviews.push(() => resolve(response)); });
          }
          return response;
        }
        if (command === 'commit_mcp_draft') {
          const definition = await (window as any).__TAURI_INTERNALS__.invoke('save_mcp_definition', { draft: args.draft });
          const targets = args.targets.length ? await (window as any).__TAURI_INTERNALS__.invoke('distribute_mcp', { definitionId: definition.id, targets: args.targets }) : [];
          return { definition, targets };
        }
        if (command === 'distribute_mcp') {
          for (const target of args.targets) {
            const key = `${args.definitionId}:${target.toolId}:${target.scope}:${target.projectPath}`;
            const row = { definitionId: args.definitionId, toolId: target.toolId, scope: target.scope, projectPath: target.projectPath ?? null, contextId: target.contextId ?? null, enabled: target.enabled };
            const index = placements.findIndex((item) => item.definitionId === row.definitionId && item.toolId === row.toolId && item.scope === row.scope && item.projectPath === row.projectPath && (item.contextId ?? null) === row.contextId);
            if (target.operation === 'remove') {
              delete managed[key];
              if (index >= 0) placements.splice(index, 1);
            } else {
              managed[key] = target.enabled;
              if (index < 0) placements.push(row); else placements[index] = row;
            }
          }
          writes.push(args);
          return args.targets.map((target: Record<string, any>) => ({ ...target, status: target.operation === 'remove' ? 'removed' : 'written', detail: 'committed', path: '/tmp/config.toml', baselineHash: 'hash-empty' }));
        }
        if (command === 'set_skill_in_library') {
          const found = skillPackages.find((item) => item.id === args.id);
          if (found) found.inLibrary = args.inLibrary;
          return null;
        }
        if (command === 'list_skill_packages') return skillPackages;
        if (command === 'list_skill_installations') return [];
        if (command === 'get_skill_enabled') return false;
        if (command === 'list_skill_recovery_issues') return [...skillIssues];
        if (command === 'scan_native_skills') return nativeSkills;
        if (command === 'list_native_skill_files') return { files: [], truncated: false };
        if (command === 'preview_skill_target') return { path: '/tmp/.codex/skills/sample', status: 'conflict', detail: '同名原生 Skills 未受当前包管理', previewToken: 'skill-token', existingDigest: 'old', packageDigest: 'new', changes: [{ path: 'SKILL.md', before: 'old text', after: 'new text', beforeSize: 8, afterSize: 8, beforeDigest: 'old', afterDigest: 'new' }] };
        if (command === 'install_skill') { writes.push(args); return { toolId: args.toolId, scope: args.scope, projectPath: args.projectPath, path: '/tmp/.codex/skills/sample', status: 'installed', detail: '完成' }; }
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        throw new Error(`Unexpected IPC: ${command}`);
      } },
    });
  });
}

async function startLibraryMcp(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库' }).click();
  await page.getByRole('tab', { name: 'MCP', exact: true }).click();
  await page.getByRole('button', { name: '新建 MCP', exact: true }).click();
  await page.getByRole('textbox', { name: '名称' }).fill('filesystem');
  await page.getByRole('textbox', { name: '命令' }).fill('npx');
}

test('MCP argument and environment fields edit with row controls, support Enter key row navigation, and keep literal values', async ({ page }) => {
  await mockResources(page);
  await page.goto('/');
  await startLibraryMcp(page);
  const dialog = page.getByRole('dialog');
  const args = dialog.getByRole('group', { name: '参数，每行一项' });
  const firstArg = args.getByRole('textbox', { name: '参数，每行一项 第 1 行' });
  await firstArg.fill('chrome-devtools-mcp@latest');
  await firstArg.press('Enter');
  const secondArg = args.getByRole('textbox', { name: '参数，每行一项 第 2 行' });
  await expect(secondArg).toBeFocused();
  await secondArg.fill('--stdio');
  const env = dialog.getByRole('group', { name: '环境变量' });
  const firstEnvKey = env.getByRole('textbox', { name: '环境变量 第 1 行键名' });
  await firstEnvKey.fill('MYSQL_PORT');
  await firstEnvKey.press('Enter');
  const firstEnvVal = env.getByRole('textbox', { name: '环境变量 第 1 行值' });
  await expect(firstEnvVal).toBeFocused();
  await firstEnvVal.fill('3216');
  await firstEnvVal.press('Enter');
  const secondEnvKey = env.getByRole('textbox', { name: '环境变量 第 2 行键名' });
  await expect(secondEnvKey).toBeFocused();
  await secondEnvKey.fill('MYSQL_PASSWORD');
  await env.getByRole('textbox', { name: '环境变量 第 2 行值' }).fill('local-secret');
  await dialog.getByRole('radio', { name: 'HTTP', exact: true }).click();
  await dialog.getByRole('textbox', { name: '网址' }).fill('https://example.com/mcp');
  const headers = dialog.getByRole('group', { name: '请求头' });
  await headers.getByRole('textbox', { name: '请求头 第 1 行键名' }).fill('Authorization');
  await headers.getByRole('textbox', { name: '请求头 第 1 行值' }).fill('Bearer local-secret');
  await headers.getByRole('button', { name: '添加一行' }).click();
  await headers.getByRole('textbox', { name: '请求头 第 2 行键名' }).fill('X-Team');
  await headers.getByRole('textbox', { name: '请求头 第 2 行值' }).fill('desk');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('请使用环境变量引用')).toHaveCount(0);
  const saved = await page.evaluate(() => (window as unknown as { __resourceMcpDefinitions: Array<{ args: string[]; env: Record<string, string>; headers: Record<string, string> }> }).__resourceMcpDefinitions[0]);
  expect(saved.args).toEqual(['chrome-devtools-mcp@latest', '--stdio']);
  expect(saved.env).toEqual({ MYSQL_PORT: '3216', MYSQL_PASSWORD: 'local-secret' });
  expect(saved.headers).toEqual({ Authorization: 'Bearer local-secret', 'X-Team': 'desk' });
});

test('library MCP quick write shows an unmanaged conflict diff and only writes after explicit confirmation', async ({ page }) => {
  await mockResources(page);
  await page.goto('/');
  await page.evaluate(() => {
    const state = window as any;
    state.__resourceMcpConflict = true;
    state.__resourceMcpDefinitions.push({ id: 'mcp-1', name: 'filesystem', transport: 'stdio', command: 'npx', args: [], url: '', env: {}, headers: {}, inLibrary: true, version: 1 });
  });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库' }).click();
  await page.getByRole('tab', { name: 'MCP', exact: true }).click();
  const marks = page.getByRole('group', { name: 'filesystem 的 CLI · 全局' });
  await marks.getByRole('button', { name: 'Codex · 未写入' }).click();
  const confirmation = page.getByRole('dialog', { name: '替换同名 MCP？' });
  await expect(confirmation).toContainText('同名原生 MCP 未受当前资料库管理，请比较后确认');
  await expect(confirmation).toContainText('old-command');
  await expect(confirmation).toContainText('"npx"');
  await expect(confirmation.getByRole('table', { name: '逐行差异' })).toBeVisible();
  await confirmation.getByRole('button', { name: '保留当前文件', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  let state = await page.evaluate(() => ({ writes: (window as any).__resourceWrites, places: (window as any).__resourceMcpPlacements, definitions: (window as any).__resourceMcpDefinitions }));
  expect(state.writes).toEqual([]);
  expect(state.places).toEqual([]);
  expect(state.definitions[0].version).toBe(1);
  await expect(marks.getByRole('button', { name: 'Codex · 未写入' })).toBeVisible();

  await marks.getByRole('button', { name: 'Codex · 未写入' }).click();
  await confirmation.getByRole('button', { name: '替换并写入', exact: true }).click();
  await expect(marks.getByRole('button', { name: 'Codex · 已生效' })).toBeVisible();
  state = await page.evaluate(() => ({ writes: (window as any).__resourceWrites, places: (window as any).__resourceMcpPlacements }));
  expect(state.writes).toEqual([expect.objectContaining({ definitionId: 'mcp-1', targets: [expect.objectContaining({ baselineHash: 'hash-empty', previewToken: 'bound-token', allowReplace: true })] })]);
  expect(state.places).toHaveLength(1);
});

test('MCP and Skill libraries are managed from the library page', async ({ page }) => {
  await mockResources(page);
  await page.goto('/');
  await page.evaluate(() => {
    (window as unknown as { __resourceSkillPackages: Array<Record<string, unknown>> }).__resourceSkillPackages.push({ id: 'alpha-id', name: 'alpha', description: 'Complete package', fileCount: 3, digest: 'new-bundle', source: 'local', compatibility: null });
  });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库' }).click();
  await page.getByRole('tab', { name: 'MCP', exact: true }).click();
  await page.getByRole('button', { name: '新建 MCP', exact: true }).click();
  await page.getByRole('textbox', { name: '名称' }).fill('filesystem');
  await page.getByRole('textbox', { name: '命令' }).fill('npx');
  await page.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('tab', { name: 'MCP', exact: true }).click();
  await expect(page.getByRole('list', { name: 'MCP 列表' }).getByText('filesystem', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '修改' }).click();
  await expect(page.getByRole('dialog').getByRole('textbox', { name: '命令' })).toHaveValue('npx');
  await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
  const library = page.getByRole('region', { name: '资料库内容' });
  await library.getByRole('tab', { name: 'Skill', exact: true }).click();
  await expect(library.getByRole('button', { name: 'alpha', exact: true })).toBeVisible();
  await expect(library.getByRole('button', { name: 'Codex · 未安装' })).toBeVisible();
  await library.getByRole('list').getByRole('button', { name: 'alpha 的更多操作' }).click();
  await page.getByRole('menuitem', { name: '删除' }).click();
  await page.getByRole('button', { name: '删除', exact: true }).last().click();
  await expect(library.getByText('还没有 Skill')).toBeVisible();
  await library.getByRole('tab', { name: 'MCP', exact: true }).click();
  await library.getByRole('list').getByRole('button', { name: 'filesystem 的更多操作' }).click();
  await page.getByRole('menuitem', { name: '删除' }).click();
  await page.getByRole('button', { name: '删除', exact: true }).last().click();
  await expect(library.getByText('还没有 MCP')).toBeVisible();
});

test('literal secrets in env rows are masked until revealed; references stay readable', async ({ page }) => {
  await mockResources(page);
  await page.goto('/');
  await startLibraryMcp(page);
  const env = page.getByRole('dialog').getByRole('group', { name: '环境变量' });
  await env.getByRole('textbox', { name: '环境变量 第 1 行键名' }).fill('GITHUB_TOKEN');
  const value = env.getByRole('textbox', { name: '环境变量 第 1 行值' });
  await value.fill('ghp_literal');
  await expect(value).toHaveAttribute('data-masked', 'true');
  await env.getByRole('button', { name: '显示第 1 行的值' }).click();
  await expect(value).not.toHaveAttribute('data-masked', 'true');
  await value.fill('${GITHUB_TOKEN}');
  await expect(env.getByRole('button', { name: /第 1 行的值/ })).toHaveCount(0);
  await expect(value).not.toHaveAttribute('data-masked', 'true');
});

test('Skill list shows writable, read-only, and plugin skills and limits actions by source', async ({ page }) => {
  await mockResources(page);
  await page.goto('/');
  await page.evaluate(() => {
    const win = window as any;
    win.__resourceSkillPackages.push({ id: 'pkg-1', name: 'managed-one', description: 'Managed copy', fileCount: 1, digest: 'new', source: 'library', compatibility: null, inLibrary: true });
    win.__resourceNativeSkills.push(
      { name: 'managed-one', path: '/tmp/skills/managed-one', digest: 'old', state: 'managed', detail: 'Managed copy', packageId: 'pkg-1', source: 'writable', pluginName: null, pluginEnabled: null },
      { name: 'local-write', path: '/tmp/skills/local-write', digest: null, state: 'external', detail: 'Writable document', packageId: null, source: 'writable', pluginName: null, pluginEnabled: null },
      { name: 'compat-read', path: '/tmp/skills/compat-read', digest: null, state: 'read_only', detail: '兼容目录，只读', packageId: null, source: 'read_only', pluginName: null, pluginEnabled: null },
      { name: 'alpha-skill', path: '/tmp/plugins/alpha/skills/alpha-skill', digest: null, state: 'read_only', detail: 'Alpha document', packageId: null, source: 'plugin', pluginName: 'Alpha Pack', pluginEnabled: true },
      { name: 'beta-skill', path: '/tmp/plugins/alpha/skills/beta-skill', digest: null, state: 'read_only', detail: 'Beta document', packageId: null, source: 'plugin', pluginName: 'Alpha Pack', pluginEnabled: true },
      { name: 'gamma-skill', path: '/tmp/plugins/gamma/skills/gamma-skill', digest: null, state: 'read_only', detail: 'Gamma document', packageId: null, source: 'plugin', pluginName: 'Gamma Pack', pluginEnabled: false },
      { name: 'quiet-skill', path: '/tmp/plugins/quiet/skills/quiet-skill', digest: null, state: 'read_only', detail: 'Quiet document', packageId: null, source: 'plugin', pluginName: 'Quiet Pack', pluginEnabled: null },
      { name: 'bad-skill', path: '/tmp/plugins/alpha/skills/bad-skill', digest: null, state: 'unreadable', detail: 'SKILL.md 应为 UTF-8', packageId: null, source: 'plugin', pluginName: 'Alpha Pack', pluginEnabled: true },
    );
    const original = win.__TAURI_INTERNALS__.invoke;
    win.__skillWrites = [];
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'read_native_skill') {
        if (String(args.directory).includes('bad-skill')) throw { message: 'SKILL.md 应为 UTF-8' };
        return { name: 'skill', path: args.directory, content: `# ${args.directory}` };
      }
      if (command === 'list_skill_installations') {
        return args.packageId === 'pkg-1' ? [{ packageId: 'pkg-1', toolId: 'codex', scope: 'global', projectPath: null, contextId: null, targetPath: '/tmp/skills/managed-one', state: 'update_available', digest: 'old' }] : [];
      }
      if (command === 'get_skill_enabled') return true;
      if (command === 'preview_skill_local' || command === 'import_skill_local' || command === 'save_native_skill') {
        win.__skillWrites.push(command);
        if (command === 'preview_skill_local') return { name: 'compat-read', source: args.source, digest: 'copy', existingDigest: null, fileCount: 1, changes: [], compatibility: null };
        if (command === 'import_skill_local') return { id: 'copied', name: 'compat-read', description: '', compatibility: null, source: args.source, digest: 'copy', fileCount: 1, updatedAt: 1, inLibrary: false };
        return null;
      }
      return original(command, args);
    };
  });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await page.getByRole('tab', { name: 'Skill', exact: true }).click();
  await expect(page.getByText('这个 CLI 还没有生效的 Skill')).toHaveCount(0);
  const alpha = page.getByRole('button', { name: /alpha-skill/ });
  const beta = page.getByRole('button', { name: /beta-skill/ });
  const gamma = page.getByRole('button', { name: /gamma-skill/ });
  const quiet = page.getByRole('button', { name: /quiet-skill/ });
  const bad = page.getByRole('button', { name: /bad-skill/ });
  // The plugin is the heading of its group; a row only says what differs from "loads with it".
  const group = (name: string) => page.locator(`[data-skill-group="${name}"]`);
  await expect(group('Alpha Pack')).toContainText('alpha-skill');
  await expect(group('Alpha Pack')).toContainText('beta-skill');
  await expect(alpha).not.toContainText('会随插件加载');
  await expect(beta).not.toContainText('会随插件加载');
  await expect(group('Gamma Pack')).toContainText('gamma-skill');
  await expect(gamma).toContainText('当前不会加载');
  await expect(group('Quiet Pack')).toContainText('quiet-skill');
  await expect(quiet).toContainText('只读');
  await expect(quiet).not.toContainText('当前不会加载');
  await expect(bad).toContainText('暂不可读取');
  await expect(page.getByRole('button', { name: /compat-read/ })).toContainText('只读');
  await expect(page.getByRole('button', { name: /local-write/ })).toContainText('本机目录');

  await page.getByRole('button', { name: /managed-one/ }).click();
  const article = page.getByRole('article');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(article.getByText('有更新')).toBeVisible();
  await expect(article.getByRole('switch', { name: '启用 Skill' })).toBeVisible();
  await expect(article.getByRole('button', { name: '从当前工具移除' })).toBeVisible();
  await expect(article.getByRole('button', { name: '保存', exact: true })).toHaveCount(0);
  await article.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(article.getByRole('button', { name: '保存', exact: true })).toBeVisible();

  await page.getByRole('button', { name: /local-write/ }).click();
  await article.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(article.getByRole('button', { name: '保存', exact: true })).toBeVisible();
  await expect(article.getByRole('button', { name: '放进资料库' })).toBeVisible();
  await expect(article.getByRole('textbox', { name: 'SKILL.md', exact: true })).toHaveAttribute('contenteditable', 'true');

  await page.getByRole('button', { name: /compat-read/ }).click();
  await expect(article.getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
  await article.getByRole('button', { name: '源码', exact: true }).click();
  await expect(article.getByRole('button', { name: '保存', exact: true })).toHaveCount(0);
  await expect(article.getByRole('switch', { name: '启用 Skill' })).toHaveCount(0);
  await expect(article.getByRole('button', { name: '从当前工具移除' })).toHaveCount(0);
  await expect(article.getByRole('textbox', { name: 'SKILL.md', exact: true })).toHaveAttribute('contenteditable', 'false');
  await article.getByRole('button', { name: '放进资料库' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__skillWrites)).toEqual(['preview_skill_local', 'import_skill_local']);
  await expect.poll(() => page.evaluate(() => (window as any).__skillWrites.includes('save_native_skill'))).toBe(false);

  await gamma.click();
  await expect(article.getByText('Gamma Pack · 当前不会加载')).toBeVisible();
  await expect(article.getByRole('button', { name: '保存', exact: true })).toHaveCount(0);
  await expect(article.getByRole('button', { name: '放进资料库' })).toHaveCount(0);
  await expect(article.getByRole('switch', { name: '启用 Skill' })).toHaveCount(0);
  await expect(article.getByRole('button', { name: '从当前工具移除' })).toHaveCount(0);
  await article.getByRole('button', { name: '源码', exact: true }).click();
  await expect(article.getByRole('textbox', { name: 'SKILL.md', exact: true })).toHaveAttribute('contenteditable', 'false');

  await quiet.click();
  await expect(article.getByText('Quiet Pack · 只读')).toBeVisible();
  await expect(article.getByText('当前不会加载')).toHaveCount(0);
  await expect(article.getByText('会随插件加载')).toHaveCount(0);

  await alpha.click();
  await expect(article.getByRole('region', { name: 'SKILL.md 预览' })).toContainText('/tmp/plugins/alpha/skills/alpha-skill');
  await bad.click();
  await expect(article.getByText('SKILL.md 应为 UTF-8')).toBeVisible();
  await expect(page.getByRole('button', { name: /alpha-skill/ })).toBeVisible();
});

