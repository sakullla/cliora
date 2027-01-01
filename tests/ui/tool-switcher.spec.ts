import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { cliHeading, cliItem, cliList, cliSwitcher, openCli } from './cli-switcher';

test.beforeEach(async ({ page }) => { await page.addInitScript(installPromptFixtureBridge); });

// A wide 工具 page lists the CLIs beside the open one; a narrow one has a searchable switcher in its header.
// The app navigation never grows with the managed list.
const tools = [
  ['codex', 'Codex'],
  ['claude_code', 'Claude Code'],
  ['grok', 'Grok'],
  ['pi', 'Pi'],
  ['open_code', 'OpenCode'],
  ['zcode', 'ZCode'],
  ['qoder_cn', 'Qoder CN'],
  ['kimi_code', 'Kimi Code'],
  ['deepseek', 'DeepSeek Harness'],
  ['codebuddy', 'CodeBuddy'],
  ['mimo_code', 'MiMo Code'],
  ['cline', 'Cline'],
  ['devin', 'Devin'],
  ['command_code', 'Command Code'],
  ['antigravity', 'Antigravity'],
  ['kiro', 'Kiro'],
] as const;

/** What one CLI reports; anything not listed is installed at 1.0.0 with nothing newer. */
type Report = { version?: string; latest?: string | null; missing?: boolean; broken?: boolean; failed?: boolean; hold?: boolean };

async function setup(page: Page, catalog: ReadonlyArray<readonly [string, string]> = tools, reports: Record<string, Report> = {}) {
  await page.addInitScript(({ catalog, reports }) => {
    const checks = { running: 0, peak: 0, started: [] as string[], release: [] as Array<() => void>, managed: 0 };
    const background = async (toolId: string) => {
      checks.started.push(toolId); checks.running++; checks.peak = Math.max(checks.peak, checks.running);
      if (reports[toolId]?.hold) await new Promise<void>(resolve => checks.release.push(resolve));
      else await new Promise(resolve => setTimeout(resolve, 5));
      checks.running--;
    };
    Object.assign(window, { toolChecks: checks, toolReports: reports, isTauri: true, __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
      if (command === 'cli_latest_version') { const latest = reports[args.toolId]?.latest; if (latest === null) throw { message: 'registry unreachable' }; return latest ?? reports[args.toolId]?.version ?? '1.0.0'; }
      if (command === 'get_bootstrap' || command === 'set_language') return { preferences: { schema_version: 1, managed_tools: catalog.map((item) => item[0]), theme: 'system', language: localStorage.getItem('cliora:language') ?? undefined }, tools: catalog.map(([id, name]) => ({ id, name })) };
      if (command === 'list_cli_adapters') return {
        registered: catalog.map(([id, name]) => ({ id, name, interfaceFormats: ['openai_responses'], management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false, projectPlugins: false } })),
        managedIds: catalog.map((item) => item[0]),
        preservedUnknown: [],
      };
      if (command === 'list_projects') return [];
      if (command === 'get_registered_tool_workspace' && args.summary) await background(args.toolId);
      if (command === 'get_registered_tool_workspace' && args.summary && reports[args.toolId]?.failed) throw { message: 'probe failed' };
      if (command === 'get_registered_tool_workspace') return { probe: { tool: args.toolId, latestVersionSupported: true, selectedPath: reports[args.toolId]?.missing || reports[args.toolId]?.broken ? null : '/fixture/cli', installations: reports[args.toolId]?.missing ? [] : [{ path: '/fixture/cli', version: reports[args.toolId]?.broken ? null : reports[args.toolId]?.version ?? '1.0.0', status: reports[args.toolId]?.broken ? 'probe_failed' : 'available', source: 'native', detail: null }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null }, profiles: [], binding: null, common: null, snapshots: [], recoveryNeeded: [], customPath: null };
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (['list_accounts', 'list_usage_queries', 'list_usage_cache', 'usage_presets', 'list_mcp_definitions', 'list_skill_packages', 'list_library_items', 'list_history_sessions', 'list_portable_items'].includes(command)) return [];
      if (command.startsWith('plugin:event|')) return 1;
      return null;
    } } });
  }, { catalog, reports });
}

/** Two CLIs whose Agents view can hold an unsaved inline draft. */
async function setupDirty(page: Page) {
  await page.addInitScript(() => {
    const entry = { id: 'fixture', name: 'reviewer', description: 'Reviews code', path: '/fixture/agents/reviewer.md', format: 'markdown', content: '---\nname: reviewer\ndescription: Reviews code\n---\nReview code.\n', enabled: true, readOnly: false, owner: '独立定义', detail: '' };
    const snapshot = (target: unknown) => ({ target, capability: { version: '1.0.0', supported: true, format: 'markdown', template: entry.content, detail: '下一次委派加载' }, entries: [entry], baseline: 'fixture-baseline', detail: '原生定义管理' });
    const catalog = [['claude_code', 'Claude Code'], ['codex', 'Codex']];
    Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: catalog.map((item) => item[0]), theme: 'system' }, tools: catalog.map(([id, name]) => ({ id, name })) };
      if (command === 'list_cli_adapters') return { registered: catalog.map(([id, name]) => ({ id, name, interfaceFormats: ['anthropic_messages'] })), managedIds: catalog.map((item) => item[0]), preservedUnknown: [] };
      if (['list_projects', 'list_usage_queries', 'list_usage_cache', 'list_accounts', 'usage_presets', 'list_mcp_definitions', 'list_skill_packages', 'list_library_items', 'list_history_sessions', 'list_portable_items'].includes(command)) return [];
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command.startsWith('plugin:event|')) return 1;
      if (command === 'get_registered_tool_workspace') return { probe: { tool: args.toolId, selectedPath: '/fixture/cli', installations: [], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['anthropic_messages'], providerPresets: [], dependencies: [] }, profiles: [], effectiveContextId: 'ctx-fixture', binding: null, snapshots: [], common: null, customPath: null, recoveryNeeded: [] };
      if (command === 'get_registered_tool_context') return { effectiveContextId: 'ctx-fixture', nativeContextError: null };
      if (command === 'scan_native_agents') return snapshot(args.target);
      return null;
    } } });
  });
}

async function expectSidebarFits(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const aside = document.querySelector<HTMLElement>('aside.sidebar');
    if (!aside) return 'missing sidebar';
    const sideways = aside.scrollWidth - aside.clientWidth;
    const tall = aside.getBoundingClientRect().bottom - window.innerHeight;
    const doc = document.documentElement.scrollWidth - window.innerWidth;
    return sideways <= 0 && tall <= 0 && doc <= 0 ? '' : `sidebar ${sideways} tall ${tall} doc ${doc}`;
  })).toBe('');
}

test('the tool list shows every managed CLI and the sidebar keeps only the pages', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await setup(page);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  // Five pages, then search, theme and settings: the column never grows with the managed list.
  await expect(nav.getByRole('button')).toHaveCount(8);
  await expect(nav.getByRole('button', { name: 'Codex', exact: true })).toHaveCount(0);

  await nav.getByRole('button', { name: '工具', exact: true }).click();
  await expect(cliHeading(page, 'Codex')).toBeVisible();
  await expect(cliSwitcher(page)).toHaveCount(0);
  await expect(cliList(page).locator('[data-tool-id]')).toHaveCount(tools.length);
  await expect(cliItem(page, 'Codex')).toHaveAttribute('aria-current', 'true');
  // Maintenance actions live inside the More menu without duplicating Launch or crowding the bar.
  const actions = page.locator('[data-tools-actions]');
  await expect(actions.getByRole('button', { name: '启动', exact: true })).toHaveCount(1);
  await expect(actions.getByRole('button', { name: '通用配置', exact: true })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: '正在使用的文件', exact: true })).toHaveCount(0);
  await actions.getByRole('button', { name: '更多配置操作' }).click();
  await expect(page.getByRole('menuitem', { name: '通用配置', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '启动', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  // One click switches, and choosing the open one again changes nothing.
  await cliItem(page, 'Kiro').click();
  await expect(cliHeading(page, 'Kiro')).toBeVisible();
  await expect(cliItem(page, 'Kiro')).toHaveAttribute('aria-current', 'true');
  await cliItem(page, 'Kiro').click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(cliHeading(page, 'Kiro')).toBeVisible();

  // A narrow page swaps the list for the switcher and back.
  for (const [width, listed] of [[1360, true], [800, false], [640, false], [1160, true]] as const) {
    await page.setViewportSize({ width, height: 600 });
    await expect(cliList(page)).toHaveCount(listed ? 1 : 0);
    await expect(cliSwitcher(page)).toHaveCount(listed ? 0 : 1);
    await expectSidebarFits(page);
  }
});

const numbered = (count: number) => Array.from({ length: count }, (_, index) => [`demo_${index + 1}`, index === 1 ? 'Demo Tool With A Deliberately Very Long Product Name For Truncation' : `Demo ${String(index + 1).padStart(2, '0')}`] as const);
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

test('many CLIs stay on one line that slides by wheel, arrow and keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, numbered(30));
  await page.goto('/');
  await openCli(page, 'Demo 01');
  const list = cliList(page);
  const line = list.locator('[data-tool-id]').first().locator('..');
  const seen = () => line.evaluate((node) => ({ rows: new Set([...node.querySelectorAll('[data-tool-id]')].map((card) => Math.round(card.getBoundingClientRect().top))).size, left: Math.round(node.scrollLeft), end: node.scrollWidth - node.clientWidth }));
  const arrow = (side: string) => list.locator(`[data-side="${side}"]`);
  for (const width of [1024, 1160, 1920, 2560]) {
    await page.setViewportSize({ width, height: 780 });
    expect((await seen()).rows, `${width}`).toBe(1);
    expect(await overflow(page), `${width}`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 1160, height: 780 });
  await expect(arrow('before')).toHaveCount(0);
  await arrow('after').click();
  await expect.poll(async () => (await seen()).left).toBeGreaterThan(200);
  await expect(arrow('before')).toHaveCount(1);
  // A plain wheel goes sideways to the end; the page itself stays.
  await line.hover();
  await page.mouse.wheel(0, 20000);
  await expect.poll(async () => { const now = await seen(); return now.end - now.left; }).toBeLessThanOrEqual(1);
  await expect(arrow('after')).toHaveCount(0);
  await cliItem(page, 'Demo 30').focus();
  await page.keyboard.press('Home');
  await expect(cliItem(page, 'Demo 01')).toBeFocused();
  await expect(cliItem(page, 'Demo 01')).toBeInViewport({ ratio: 1 });
});

test('switching CLI with an unsaved draft asks once, and cancel keeps the CLI and draft', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await setupDirty(page);
  await page.goto('/');
  await openCli(page, 'Claude Code');
  await expect(page.getByRole('heading', { name: 'Claude Code', level: 2 })).toBeVisible();
  await page.getByRole('tab', { name: 'Agents', exact: true }).click();
  await page.getByRole('listitem').filter({ has: page.getByText('reviewer', { exact: true }) }).getByRole('button').click();
  await page.getByRole('article', { name: 'reviewer' }).getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('textbox', { name: '原生 Agent 定义', exact: true });
  await editor.fill('unsaved draft');

  await openCli(page, 'Codex');
  const confirm = page.getByRole('dialog').filter({ hasText: '尚未保存' });
  await expect(confirm).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(editor).toContainText('unsaved draft');
  await expect(page.getByRole('heading', { name: 'Claude Code', level: 2 })).toBeVisible();
  await expect(cliItem(page, 'Claude Code')).toHaveAttribute('aria-current', 'true');

  // The command palette tool item uses the same channel: one prompt, then the CLI changes.
  await page.keyboard.press('Control+K');
  const palette = page.getByRole('dialog', { name: '快速前往' });
  await palette.getByRole('combobox', { name: '搜索会话、页面、工具、项目或操作' }).fill('Codex');
  await palette.getByRole('option', { name: /Codex/ }).first().click();
  await expect(confirm).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await confirm.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Codex', level: 2 })).toBeVisible();
  await expect(cliItem(page, 'Codex')).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('seven tools fit a wide window and keep missing, failed and available versions distinct', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 930 });
  await setup(page, tools.slice(0, 7), {
    codex: { latest: '1.2.0' }, claude_code: { missing: true }, grok: { failed: true }, pi: { broken: true },
  });
  await page.goto('/');
  await openCli(page, 'Codex');
  const list = cliList(page);
  const arrows = list.locator('button[data-side]');
  await expect(cliItem(page, 'Codex')).toHaveAttribute('data-state', 'update');
  await expect(cliItem(page, 'Claude Code').getByText('未安装')).toBeVisible();
  await expect(cliItem(page, 'Grok').getByText('检测失败')).toBeVisible();
  await expect(cliItem(page, 'Pi').getByText('需要处理')).toBeVisible();
  await expect(cliItem(page, 'OpenCode').getByText('1.0.0')).toBeVisible();
  await expect(arrows).toHaveCount(0);
  await expect(cliItem(page, 'Claude Code')).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1160, height: 780 });
  await list.locator('[data-side="after"]').click();
  await expect(list.locator('[data-side="before"]')).toBeVisible();
  const line = list.locator('[data-tool-id]').first().locator('..');
  await expect.poll(() => line.evaluate(node => {
    const viewport = node.getBoundingClientRect();
    return [...node.parentElement!.querySelectorAll('[data-side]')].every(arrow => {
      const bounds = arrow.getBoundingClientRect();
      return bounds.right <= viewport.left || bounds.left >= viewport.right;
    });
  })).toBe(true);
  await page.setViewportSize({ width: 1600, height: 930 });
  await expect(arrows).toHaveCount(0);
  await expect(cliItem(page, 'Claude Code')).toBeInViewport({ ratio: 1 });
});

test('tool search preserves the visible update target and gives focus back when clearing filters', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, tools, { kiro: { latest: '2.0.0' }, codebuddy: { broken: true } });
  await page.goto('/');
  await openCli(page, 'Codex');
  const list = cliList(page);
  const search = page.getByRole('textbox', { name: '搜索 CLI' });
  const attention = page.locator('[data-tool-search]').getByRole('button', { name: /需要处理/ });
  await expect(cliItem(page, 'Kiro')).toHaveAttribute('data-state', 'update');
  await attention.click();
  await expect(list.locator('[data-tool-id]')).toHaveCount(3);
  await search.fill('Grok');
  await expect(list.getByRole('status')).toHaveText('没有匹配的工具');
  await expect(cliItem(page, 'Codex')).toHaveCount(0);
  const heading = await cliHeading(page, 'Codex').boundingBox();
  expect(heading!.width).toBeGreaterThan(30);
  await expect(page.locator('[data-install-status] strong')).toHaveText('1.0.0');
  await list.getByRole('button', { name: '显示全部工具' }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(list.locator('[data-tool-id]')).toHaveCount(tools.length);
  await search.fill('Kiro');
  await search.press('ArrowDown');
  await expect(cliItem(page, 'Kiro')).toBeFocused();
  await expect(cliHeading(page, 'Codex')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await search.fill('Kiro');
  await search.press('Enter');
  await expect(cliHeading(page, 'Kiro')).toBeVisible();
});
