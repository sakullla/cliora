import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Locator, type Page } from '@playwright/test';
import { holdCommands } from './heldCommands';
import { expect, test } from './sharedPage';

// The library as one list; from about 1100px it stands beside the open entry (library-tags and library-rules cover that).
test.beforeEach(({ page }) => page.setViewportSize({ width: 1104, height: 720 }));

test.beforeEach(async ({ page }) => { await page.addInitScript(installPromptFixtureBridge); });

const shortName = 'chrome-devtools-mcp';
const longName = 'long-library-mcp-name-'.repeat(5);
const summary = `npx ${'chrome-devtools-mcp@latest '.repeat(8)}`.trim();
const placedTools = Array.from({ length: 18 }, (_, index) => {
  const number = String(index + 1).padStart(2, '0');
  return { id: `cli_${number}`, name: `CLI ${number}` };
});
const extraTool = { id: 'cli_extra', name: 'CLI Extra' };
const tools = [...placedTools, extraTool];

type Line = { lines: number; width: number; height: number; scrollWidth: number; clientWidth: number; whiteSpace: string; overflowWrap: string; textOverflow: string; text: string };

async function installLibrary(page: Page, definitions: Array<Record<string, unknown>>) {
  const placements = definitions.flatMap((item) => item.id === 'mcp-chrome'
    ? placedTools.map((tool) => ({ definitionId: item.id, toolId: tool.id, scope: 'global', projectPath: null, enabled: true, contextId: null }))
    : []);
  await page.addInitScript(({ tools: toolList, definitions: definitionList, placements: placementList }) => {
    const definitions = definitionList.map((item) => ({ ...item }));
    const placements = placementList.map((item) => ({ ...item }));
    const facet = { state: 'available', reason: '' };
    const registered = toolList.map((tool) => ({ id: tool.id, name: tool.name, interfaceFormats: [], nativeConfig: facet, resources: facet }));
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: toolList.map((tool) => tool.id), theme: 'system' }, tools: registered.map((tool) => ({ ...tool, installation: 'not_checked', configuration: 'not_checked' })) };
        if (command === 'list_cli_adapters') return { registered, managedIds: toolList.map((tool) => tool.id), preservedUnknown: [] };
        if (command === 'list_projects') return [];
        if (command === 'list_accounts') return [];
        // Native IPC returns independent snapshots, not aliases of the mock's mutable store.
        if (command === 'list_mcp_definitions') return structuredClone(definitions);
        if (command === 'list_mcp_placements') return structuredClone(placements);
        if (command === 'list_native_mcp') return [];
        if (command === 'preview_mcp_targets') return args.targets.map((target: Record<string, unknown>) => ({ ...target, status: 'ready', detail: '将创建 CLI 原生条目', path: '/tmp/config.toml', baselineHash: 'hash-empty', previewToken: 'bound-token', existing: null, proposed: { command: 'npx' } }));
        if (command === 'preview_mcp_draft') return { draft: args.draft, targets: args.targets.map((target: Record<string, unknown>) => ({ ...target, status: 'ready', detail: '将移除当前受管理的原生条目', path: '/tmp/config.toml', baselineHash: 'hash-remove', previewToken: 'bound-remove-token', existing: { command: 'npx' }, proposed: null })) };
        if (command === 'commit_mcp_draft') {
          const definition = await (window as any).__TAURI_INTERNALS__.invoke('save_mcp_definition', { draft: args.draft });
          const targets = await (window as any).__TAURI_INTERNALS__.invoke('distribute_mcp', { definitionId: definition.id, targets: args.targets });
          return { definition, targets };
        }
        if (command === 'distribute_mcp') {
          for (const target of args.targets) {
            const row = { definitionId: args.definitionId, toolId: target.toolId, scope: target.scope, projectPath: target.projectPath ?? null, enabled: target.enabled !== false, contextId: target.contextId ?? null };
            const index = placements.findIndex((item) => item.definitionId === row.definitionId && item.toolId === row.toolId && item.scope === row.scope && item.projectPath === row.projectPath);
            if (target.operation === 'remove') { if (index >= 0) placements.splice(index, 1); }
            else if (index < 0) placements.push(row); else placements[index] = row;
          }
          return args.targets.map((target: Record<string, any>) => ({ ...target, status: target.operation === 'remove' ? 'removed' : 'written', detail: 'committed', path: '/tmp/config.toml', baselineHash: 'hash-empty' }));
        }
        if (command === 'remove_native_mcp') {
          const index = placements.findIndex((item) => item.toolId === args.target.toolId && item.scope === args.target.scope && (item.projectPath ?? null) === (args.target.projectPath ?? null));
          if (index >= 0) placements.splice(index, 1);
          return null;
        }
        if (command === 'save_mcp_definition') {
          const item = { ...args.draft, id: args.draft.id ?? `mcp-${definitions.length + 1}`, version: (args.draft.expectedVersion ?? 0) + 1 };
          const index = definitions.findIndex((old) => old.id === item.id);
          if (index < 0) definitions.push(item); else definitions[index] = item;
          return item;
        }
        if (command === 'delete_mcp_definition') {
          const index = definitions.findIndex((item) => item.id === args.id && item.version === args.expectedVersion);
          if (index >= 0) definitions.splice(index, 1);
          return null;
        }
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null },
          profiles: [], common: null, binding: null, effectiveContextId: null, snapshots: [], recoveryNeeded: [], customPath: null,
        };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'list_library_items' || command === 'list_skill_packages' || command === 'list_history_sessions' || command === 'list_portable_items') return [];
        return null;
      } },
    });
  }, { tools, definitions, placements });
}

function mcpDefinition(id: string, name: string, commandSummary: string) {
  const [command, ...args] = commandSummary.split(' ');
  return { id, name, transport: 'stdio', command, args, url: '', env: {}, headers: {}, inLibrary: true, version: 1 };
}

async function openLibraryMcp(page: Page) {
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  await page.getByRole('tab', { name: 'MCP', exact: true }).click();
  await expect(page.getByRole('region', { name: '资料库 MCP' })).toBeVisible();
}

async function readLine(locator: Locator): Promise<Line> {
  return locator.evaluate((node) => {
    const style = getComputedStyle(node);
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((rect) => rect.width > 0.5 && rect.height > 0.5);
    const box = node.getBoundingClientRect();
    return { lines: new Set(rects.map((rect) => Math.round(rect.top))).size, width: box.width, height: box.height, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap, textOverflow: style.textOverflow, text: node.textContent ?? '' };
  });
}

function expectHorizontal(line: Line, label: string) {
  expect(line.lines, label).toBe(1);
  expect(line.height, label).toBeLessThan(32);
  expect(line.width, label).toBeGreaterThan(40);
  expect(line.whiteSpace, label).toContain('nowrap');
  expect(line.overflowWrap, label).not.toBe('anywhere');
}

test('library MCP details keep long text and all CLI targets without horizontal overflow', async ({ page }) => {
  await installLibrary(page, [mcpDefinition('mcp-chrome', shortName, summary), mcpDefinition('mcp-long', longName, summary)]);
  await page.setViewportSize({ width: 1104, height: 900 });
  await openLibraryMcp(page);
  const workspace = page.getByRole('region', { name: '资料库 MCP' });
  const list = page.getByRole('list', { name: 'MCP 列表' });
  const row = list.locator('li[data-mcp-id="mcp-chrome"]');
  const longRow = list.getByRole('listitem').filter({ hasText: longName });
  await expect(row.getByText('已写入 18 处')).toBeVisible();
  // The marks are in the detail of the picked row.
  await expect(row.getByRole('button', { name: shortName, exact: true })).toHaveAttribute('aria-current', 'true');
  const detail = workspace.locator('[data-library-detail]');
  const marks = detail.getByRole('group', { name: `${shortName} 的 CLI · 全局` });
  await expect(marks.getByRole('button')).toHaveCount(tools.length);

  const wideName = await readLine(row.locator('[title]').first());
  expectHorizontal(wideName, 'wide name');
  const wideSummary = await readLine(row.locator('[data-shrink]').last());
  expectHorizontal(wideSummary, 'wide summary');
  expect(wideSummary.scrollWidth).toBeGreaterThan(wideSummary.clientWidth + 1);
  expect(wideSummary.textOverflow).toBe('ellipsis');
  const wideLong = await readLine(longRow.locator('[title]').first());
  expectHorizontal(wideLong, 'wide long name');
  expect(wideLong.scrollWidth).toBeGreaterThan(wideLong.clientWidth + 1);
  expect(wideLong.textOverflow).toBe('ellipsis');
  expect(await workspace.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 720, height: 900 });
  await expect(marks.getByRole('button')).toHaveCount(tools.length);
  expect(await workspace.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  expectHorizontal(await readLine(row.locator('[title]').first()), 'narrow name');
  expectHorizontal(await readLine(longRow.locator('[title]').first()), 'narrow long name');

  await page.setViewportSize({ width: 1104, height: 900 });
  const extra = marks.getByRole('button', { name: 'CLI Extra · 未写入' });
  await extra.click();
  await expect(marks.getByRole('button', { name: 'CLI Extra · 已生效' })).toBeVisible();
  await expect(row.getByText('已写入 19 处')).toBeVisible();
  await marks.getByRole('button', { name: 'CLI Extra · 已生效' }).click();
  const removalConfirm = page.getByRole('dialog', { name: '从 CLI 移除 MCP' });
  await removalConfirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect(marks.getByRole('button', { name: 'CLI Extra · 未写入' })).toBeVisible();
  await expect(row.getByText('已写入 18 处')).toBeVisible();

  await row.getByRole('button', { name: `${shortName} 的更多操作`, exact: true }).click();
  await page.getByRole('menu', { name: `${shortName} 的更多操作` }).getByRole('menuitem', { name: '创建副本', exact: true }).click();
  await expect(list.getByRole('listitem').filter({ hasText: `${shortName}-copy` })).toBeVisible();
  await row.getByRole('button', { name: `${shortName} 的更多操作`, exact: true }).click();
  await page.getByRole('menu', { name: `${shortName} 的更多操作` }).getByRole('menuitem', { name: '删除', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除 MCP' });
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await detail.getByRole('button', { name: '修改', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '修改 MCP' });
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(editor).toHaveCount(0);

  await page.getByRole('textbox', { name: '搜索资料' }).fill('zzz-no-such-mcp');
  await expect(workspace.getByText('没有匹配「zzz-no-such-mcp」的 MCP。')).toBeVisible();
  await workspace.getByRole('button', { name: '清除搜索' }).click();
  await expect(row).toBeVisible();
});

test('library MCP empty and no-match states stay distinct', async ({ page }) => {
  await installLibrary(page, []);
  await page.setViewportSize({ width: 1104, height: 900 });
  await openLibraryMcp(page);
  const workspace = page.getByRole('region', { name: '资料库 MCP' });
  await expect(workspace.getByText('还没有 MCP', { exact: true })).toBeVisible();
  await expect(workspace.getByText('新建时填写连接方式，并勾选要写入的 CLI。')).toBeVisible();
  await expect(workspace.getByRole('button', { name: '新建第一个 MCP', exact: true })).toBeEnabled();
  await page.getByRole('textbox', { name: '搜索资料' }).fill('zzz-no-such-mcp');
  await expect(workspace.getByText('没有匹配「zzz-no-such-mcp」的 MCP。')).toBeVisible();
  await expect(workspace.getByText('还没有 MCP', { exact: true })).toHaveCount(0);
  await workspace.getByRole('button', { name: '清除搜索' }).click();
  await expect(workspace.getByText('还没有 MCP', { exact: true })).toBeVisible();
});

test('library MCP read failures never masquerade as empty or clear placements', async ({ page }) => {
  await installLibrary(page, [mcpDefinition('mcp-chrome', shortName, summary)]);
  await page.addInitScript(() => {
    const win = window as any;
    const invoke = win.__TAURI_INTERNALS__.invoke;
    win.__failMcpReads = true;
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (win.__failMcpReads && (command === 'list_mcp_definitions' || command === 'list_mcp_placements')) throw new Error('temporary library read failure');
      return invoke(command, args);
    };
  });
  await openLibraryMcp(page);
  const workspace = page.getByRole('region', { name: '资料库 MCP' });
  await expect(workspace.getByText('暂时无法读取 MCP', { exact: true })).toBeVisible();
  await expect(workspace.getByText('还没有 MCP', { exact: true })).toHaveCount(0);
  await page.evaluate(() => { (window as any).__failMcpReads = false; });
  await workspace.getByRole('button', { name: '重试', exact: true }).click();
  const row = page.getByRole('list', { name: 'MCP 列表' }).locator('li[data-mcp-id="mcp-chrome"]');
  await expect(row.getByText('已写入 18 处')).toBeVisible();
  await page.evaluate(() => { (window as any).__failMcpReads = true; });
  await workspace.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(workspace.getByText('MCP 列表可能已过期', { exact: true })).toBeVisible();
  await expect(row.getByText('已写入 18 处')).toBeVisible();
  await expect(workspace.locator('[data-library-detail]').getByRole('group', { name: `${shortName} 的 CLI · 全局` }).getByRole('button')).toHaveCount(tools.length);
  await page.evaluate(() => { (window as any).__failMcpReads = false; });
  await workspace.getByRole('button', { name: '重试', exact: true }).click();
  await expect(workspace.getByText('MCP 列表可能已过期', { exact: true })).toHaveCount(0);
});

test('library MCP rows stay in name order through writes, removals and saves', async ({ page }) => {
  // The mock returns rows out of order, as a recently-updated-first list would.
  await installLibrary(page, [mcpDefinition('mcp-zeta', 'zeta', 'npx zeta'), mcpDefinition('mcp-chrome', 'Beta', 'npx beta'), mcpDefinition('mcp-alpha', 'alpha', 'npx alpha')]);
  await page.setViewportSize({ width: 1104, height: 900 });
  await openLibraryMcp(page);
  const list = page.getByRole('list', { name: 'MCP 列表' });
  const order = () => list.locator(':scope > li').evaluateAll(rows => rows.map(row => row.getAttribute('data-mcp-id')));
  const expected = ['mcp-alpha', 'mcp-chrome', 'mcp-zeta'];
  await expect.poll(order).toEqual(expected);

  const detail = page.locator('[data-library-detail]');
  await list.getByRole('button', { name: 'Beta', exact: true }).click();
  const marks = detail.getByRole('group', { name: 'Beta 的 CLI · 全局' });
  await marks.getByRole('button', { name: 'CLI 01 · 已生效' }).click();
  await page.getByRole('dialog', { name: '从 CLI 移除 MCP' }).getByRole('button', { name: '移除', exact: true }).click();
  await expect(marks.getByRole('button', { name: 'CLI 01 · 未写入' })).toBeVisible();
  expect(await order()).toEqual(expected);
  await marks.getByRole('button', { name: 'CLI 01 · 未写入' }).click();
  await expect(marks.getByRole('button', { name: 'CLI 01 · 已生效' })).toBeVisible();
  expect(await order()).toEqual(expected);

  await list.getByRole('button', { name: 'alpha', exact: true }).click();
  await detail.getByRole('button', { name: '修改', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '修改 MCP' });
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect(await order()).toEqual(expected);
  await page.getByRole('region', { name: '资料库 MCP' }).getByRole('button', { name: '刷新', exact: true }).click();
  await expect.poll(order).toEqual(expected);
});

// The MCP list carries the same search and clear action as the prompt, rule and Skill lists,
// without a hit-count/source line, so finding one of the four types reads the same way.
test('library MCP search narrows rows and clears like the other library lists', async ({ page }) => {
  await installLibrary(page, [
    mcpDefinition('mcp-chrome', shortName, summary),
    mcpDefinition('mcp-long', longName, summary),
    mcpDefinition('mcp-playwright', 'playwright-mcp', 'npx playwright@latest'),
  ]);
  await page.setViewportSize({ width: 1360, height: 900 });
  await openLibraryMcp(page);
  const workspace = page.getByRole('region', { name: '资料库 MCP' });
  const list = page.getByRole('list', { name: 'MCP 列表' });
  const search = page.getByRole('textbox', { name: '搜索资料' });
  await expect(workspace.locator('[data-mcp-id]')).toHaveCount(3);
  // No hit-count, source or usage-explanation line: the rows and their marks say it.
  await expect(workspace.getByText(/命中 \d+ \/ 共|本机资料库|亮着的图标/)).toHaveCount(0);
  // The command is part of what MCP search covers, not only the name.
  await search.fill('playwright');
  await expect(workspace.locator('[data-mcp-id]')).toHaveCount(1);
  await expect(list.locator(':scope > li')).toHaveCount(1);
  await expect(list.locator('li[data-mcp-id="mcp-playwright"]')).toBeVisible();
  await workspace.getByRole('button', { name: '清空搜索' }).click();
  await expect(search).toHaveValue('');
  await expect(workspace.locator('[data-mcp-id]')).toHaveCount(3);
  await expect(list.locator(':scope > li')).toHaveCount(3);
  // A keyword that matches nothing keeps its own clear action.
  await search.fill('zzz-no-such-mcp');
  await expect(workspace.locator('[data-mcp-id]')).toHaveCount(0);
  await expect(workspace.getByText('没有匹配「zzz-no-such-mcp」的 MCP。')).toBeVisible();
  await workspace.getByRole('button', { name: '清除搜索' }).click();
  await expect(workspace.locator('[data-mcp-id]')).toHaveCount(3);
  // The rows never scroll sideways in the narrow window.
  for (const width of [900, 720, 640]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await workspace.evaluate(node => node.scrollWidth - node.clientWidth), String(width)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), String(width)).toBeLessThanOrEqual(0);
  }
});

test('a wide window shows the picked MCP beside the list, names its variables, and hides their values', async ({ page }) => {
  await installLibrary(page, [
    mcpDefinition('mcp-chrome', shortName, summary),
    { ...mcpDefinition('mcp-token', 'example-token-server', 'example-server --verbose'), env: { EXAMPLE_TOKEN: 'fixture-env-value' } },
  ]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openLibraryMcp(page);
  const workspace = page.getByRole('region', { name: '资料库 MCP' });
  const list = page.getByRole('list', { name: 'MCP 列表' });
  const row = (name: string) => list.getByRole('button', { name, exact: true });
  const detail = workspace.getByRole('article');
  // The first row is current from the start, so the detail is never blank.
  await expect(row(shortName)).toHaveAttribute('aria-current', 'true');
  await expect(detail).toHaveAccessibleName(`${shortName} 的详情`);

  await row('example-token-server').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(row('example-token-server')).toHaveAttribute('aria-current', 'true');
  await expect(row(shortName)).not.toHaveAttribute('aria-current', 'true');
  await expect(detail).toHaveAccessibleName('example-token-server 的详情');
  await expect(detail).toContainText('--verbose');
  await expect(detail).toContainText('EXAMPLE_TOKEN');
  await expect(workspace).not.toContainText('fixture-env-value');

  // Every action of a row is in the detail or its menu.
  const marks = detail.getByRole('group', { name: 'example-token-server 的 CLI · 全局' });
  await marks.getByRole('button', { name: 'CLI Extra · 未写入' }).click();
  await expect(marks.getByRole('button', { name: 'CLI Extra · 已生效' })).toBeVisible();
  await expect(list.locator('[data-mcp-id="mcp-token"]')).toContainText('已写入 1 处');
  await detail.getByRole('button', { name: 'example-token-server 的更多操作', exact: true }).click();
  await expect(page.getByRole('menuitem')).toHaveText(['创建副本', '删除']);
  await page.keyboard.press('Escape');
  await detail.getByRole('button', { name: '修改', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '修改 MCP' })).toBeVisible();
});

/** Every text, tooltip and accessible name on the page; fields for editing are not among them. */
const readable = (page: Page) => page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll('[title], [aria-label]')].map((node) => `${node.getAttribute('title')} ${node.getAttribute('aria-label')}`)].join('\n'));

test('credentials in arguments and addresses are masked to read and kept to edit and copy, in a list and beside it', async ({ page }) => {
  const args = ['-y', 'synthetic-server', '--api-key', 'canary-one', '--token=canary-two', '--team', 'orchard'];
  const url = 'https://user:canary-three@mcp.example.test/v1?api_key=canary-four&team=orchard';
  await page.setViewportSize({ width: 1160, height: 900 });
  await installLibrary(page, [
    { ...mcpDefinition('mcp-local', 'local-server', 'npx'), args },
    { ...mcpDefinition('mcp-remote', 'remote-server', ''), transport: 'http', url },
  ]);
  await openLibraryMcp(page);
  const local = page.locator('[data-mcp-id="mcp-local"]');
  const remote = page.locator('[data-mcp-id="mcp-remote"]');
  const editor = page.getByRole('dialog', { name: '修改 MCP' });
  // The editor is where the real value is needed.
  const editsUrl = () => expect.poll(() => editor.locator('input, textarea').evaluateAll((fields) => fields.map((field) => (field as HTMLInputElement).value))).toContain(url);
  await expect(local).toContainText('npx -y synthetic-server --api-key •••••• --token=•••••• --team orchard');
  await expect(remote).toContainText('https://••••••@mcp.example.test/v1?api_key=••••••&team=orchard');
  expect(await readable(page)).not.toContain('canary');
  await remote.getByRole('button', { name: 'remote-server', exact: true }).click();
  await page.locator('[data-library-detail]').getByRole('button', { name: '修改', exact: true }).click();
  await editsUrl();
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);

  // The detail beside the list, first of the local entry and then of the remote one.
  await page.setViewportSize({ width: 1920, height: 900 });
  await local.getByRole('button', { name: 'local-server', exact: true }).click();
  await expect(page.getByText('--token=••••••', { exact: false })).toHaveCount(2);
  expect(await readable(page)).not.toContain('canary');
  await remote.click();
  await expect(page.getByText('api_key=••••••', { exact: false })).toHaveCount(2);
  expect(await readable(page)).not.toContain('canary');
  await holdCommands(page);
  await local.getByRole('button', { name: 'local-server 的更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '创建副本', exact: true }).click();
  await expect(page.locator('[data-mcp-id]')).toHaveCount(3);
  expect(await page.evaluate(() => (window as any).__held.seen.filter((call: any) => call.command === 'save_mcp_definition').map((call: any) => call.args.draft.args))).toEqual([args]);
  await page.getByRole('button', { name: '修改', exact: true }).first().click();
  await editsUrl();
});

test('the edit dialog hides environment values and headers with glued, plural and numbered names', async ({ page }) => {
  const hidden = { PGPASSWORD: 'canary-1', API_KEYS: 'canary-2', API_KEY2: 'canary-3', AUTHTOKENS: 'canary-4', DB_PWD: 'canary-5' };
  await installLibrary(page, [
    { ...mcpDefinition('mcp-local', 'local', 'npx local'), env: { ...hidden, REGION: 'eu-demo' } },
    { ...mcpDefinition('mcp-remote', 'remote', ''), transport: 'http', url: 'https://example.test/mcp', headers: { Cookie: 'canary-6', 'X-Tokens': 'canary-7', 'X-Region': 'eu-demo' } },
  ]);
  await openLibraryMcp(page);
  for (const [id, masked] of [['mcp-local', Object.keys(hidden)], ['mcp-remote', ['Cookie', 'X-Tokens']]] as const) {
    const row = page.locator(`li[data-mcp-id="${id}"] [data-list-row] > button`);
    if (await row.getAttribute('aria-current') !== 'true') await row.click();
    await page.locator('[data-library-detail]').getByRole('button', { name: '修改', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '修改 MCP' });
    const rows = editor.locator('[data-row]:not([data-single])');
    await expect(rows).toHaveCount(masked.length + 1);
    expect(await rows.evaluateAll((items) => items.filter((item) => {
      const value = item.querySelectorAll('input')[1];
      return value.hasAttribute('data-masked') && getComputedStyle(value).getPropertyValue('-webkit-text-security') === 'disc';
    }).map((item) => item.querySelector('input')!.value))).toEqual(masked);
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);
  }
});
