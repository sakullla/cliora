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

const options = (page: Page) => page.getByRole('listbox', { name: /，切换 CLI$/ }).getByRole('option');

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

test('the narrow header switcher is searched and driven by keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await setup(page, tools, { grok: { latest: '1.2.0' }, pi: { missing: true } });
  await page.goto('/');
  await openCli(page, 'Codex');
  const picker = cliSwitcher(page);
  await expect(picker).toHaveAccessibleName('Codex，切换 CLI');
  await picker.focus();
  await page.keyboard.press('ArrowDown');
  const search = page.getByRole('textbox', { name: '搜索 CLI' });
  await expect(search).toBeFocused();
  await expect(options(page)).toHaveCount(tools.length);
  await expect(options(page).filter({ has: page.getByText('Codex', { exact: true }) })).toHaveAttribute('aria-selected', 'true');
  // The same marks as the list, in words; a CLI that is not installed goes last.
  await expect(options(page).filter({ has: page.getByText('Grok', { exact: true }) })).toContainText('可更新');
  await expect(options(page).last()).toHaveText(/^Pi\s*未安装$/);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(cliHeading(page, 'Claude Code')).toBeVisible();
  await picker.focus();
  await page.keyboard.press('Enter');
  await search.fill('kir');
  await expect(options(page)).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(cliHeading(page, 'Kiro')).toBeVisible();
  await picker.focus();
  await page.keyboard.press('Enter');
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(cliHeading(page, 'Kiro')).toBeVisible();
});

const numbered = (count: number) => Array.from({ length: count }, (_, index) => [`demo_${index + 1}`, index === 1 ? 'Demo Tool With A Deliberately Very Long Product Name For Truncation' : `Demo ${String(index + 1).padStart(2, '0')}`] as const);
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

for (const count of [0, 1, 2, 30]) test(`${count} managed CLIs get a complete layout from 720 to 2560px`, async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, numbered(count));
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  if (!count) {
    await expect(page.getByRole('heading', { name: '没有管理中的工具' })).toBeVisible();
    for (const width of [720, 2560]) { await page.setViewportSize({ width, height: 780 }); expect(await overflow(page)).toBeLessThanOrEqual(0); }
    await expect(cliList(page)).toHaveCount(0);
    await page.getByRole('main').getByRole('button', { name: '前往设置' }).click();
    await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
    return;
  }
  await expect(cliHeading(page, 'Demo 01')).toBeVisible();
  for (const width of [720, 1024, 1160, 1920, 2560]) {
    await page.setViewportSize({ width, height: 780 });
    await expect(cliList(page)).toHaveCount(count > 1 && (width > 1000 || count <= 4) ? 1 : 0);
    await expect(cliSwitcher(page)).toHaveCount(count > 4 && width < 1000 ? 1 : 0);
    // The way to add or remove CLIs is there for every number of them.
    await expect(page.getByRole('main').getByRole('button', { name: '管理工具' })).toBeInViewport({ ratio: 1 });
    expect(await overflow(page), `${width}px`).toBeLessThanOrEqual(0);
  }
  if (count < 2) return;
  const list = cliList(page);
  await expect(page.getByRole('main').getByRole('textbox', { name: '搜索 CLI' })).toHaveCount(count > 10 ? 1 : 0);
  await expect(page.getByRole('main').getByRole('button', { name: /^需要处理/ })).toHaveCount(count > 10 ? 1 : 0);
  // A long name is cut with its full text in the title, and nothing around the cards moves on a switch. (The name of
  // the open CLI ends at the update entry, so only its start follows its length.)
  await page.setViewportSize({ width: 1160, height: 780 });
  const place = () => page.evaluate(() => ['[data-workspace-chrome]', '[data-update-entry]', '[role="tablist"]', '[role="tab"]', '[data-tools-scope]'].map((selector) => { const box = document.querySelector(selector)!.getBoundingClientRect(); return [Math.round(box.x), Math.round(box.y)]; }));
  const before = await place();
  const long = list.locator('[data-tool-id="demo_2"]');
  await expect(long).toHaveAttribute('title', /^Demo Tool With A Deliberately Very Long Product Name For Truncation · /);
  expect(await list.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  await long.click();
  await expect(page.locator('[data-workspace-chrome] h2')).toHaveAttribute('title', numbered(2)[1][1]);
  await expect(page.getByText('安装与更新', { exact: true })).toBeInViewport({ ratio: 1 });
  expect(await place()).toEqual(before);
  await page.setViewportSize({ width: 720, height: 780 });
  await expect(count > 4 ? cliSwitcher(page) : list.locator('[data-tool-id="demo_2"]')).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('安装与更新', { exact: true })).toBeInViewport({ ratio: 1 });
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});

test('thirty CLIs are reached by keyboard alone and the open one stays in view', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, numbered(30));
  await page.goto('/');
  await openCli(page, 'Demo 01');
  const list = cliList(page);
  const search = page.getByRole('main').getByRole('textbox', { name: '搜索 CLI' });
  await search.focus();
  await page.keyboard.type('demo 27');
  await expect(list.locator('[data-tool-id]')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(cliHeading(page, 'Demo 27')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(list.locator('[data-tool-id]')).toHaveCount(30);
  await expect(cliItem(page, 'Demo 27')).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.getElementById('main')!.scrollTop)).toBe(0);
  // One Tab stop at the open CLI, then arrows; moving the focus alone switches nothing.
  await expect(list.locator('[data-tool-id][tabindex="0"]')).toHaveCount(1);
  await cliItem(page, 'Demo 27').focus();
  await page.keyboard.press('End');
  await expect(cliItem(page, 'Demo 30')).toBeFocused();
  await expect(cliHeading(page, 'Demo 27')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(cliHeading(page, 'Demo 30')).toBeVisible();
  await expect(cliItem(page, 'Demo 30')).toBeFocused();
  await search.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Home');
  await expect(cliItem(page, 'Demo 01')).toBeFocused();
  await expect(cliItem(page, 'Demo 01')).toBeInViewport({ ratio: 1 });
  await search.fill('nothing like this');
  await expect(list.getByRole('status')).toHaveText('没有匹配的工具');
});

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

test('the list marks updates and problems without moving rows, and never calls an unknown state current', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, numbered(12), { demo_3: { latest: '1.4.0' }, demo_4: { broken: true }, demo_5: { failed: true }, demo_6: { latest: null }, demo_7: { missing: true } });
  await page.goto('/');
  await openCli(page, 'Demo 01');
  const list = cliList(page);
  const row = (id: number) => list.locator(`[data-tool-id="demo_${id}"]`);
  await expect(row(12)).toHaveAttribute('data-state', 'current');
  for (const [id, state, words] of [[3, 'update', '可更新'], [4, 'problem', '需要处理'], [5, 'unknown', '检测失败'], [6, 'unverified', '未确认是否最新'], [7, 'missing', '未安装'], [8, 'current', '已是最新']] as const) {
    await expect(row(id)).toHaveAttribute('data-state', state);
    await expect(row(id)).toHaveAccessibleName(new RegExp(`${words}$`));
  }
  const order = () => list.locator('[data-tool-id]').evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.toolId));
  const expected = [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 7].map((id) => `demo_${id}`);
  expect(await order()).toEqual(expected);
  await expect(list.getByRole('group', { name: '未安装' }).locator('[data-tool-id]')).toHaveCount(1);
  const attention = page.getByRole('main').getByRole('button', { name: /^需要处理/ });
  await expect(attention).toHaveText('需要处理2');
  await attention.click();
  // The open CLI stays in the filtered list.
  expect(await order()).toEqual(['demo_1', 'demo_3', 'demo_4']);
  await attention.click();
  expect(await order()).toEqual(expected);
});

test('a remote host shows its own versions, and a failed host check is not up to date', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  // On this computer every CLI is current; the host has other versions.
  await setup(page, numbered(4));
  await page.addInitScript(() => {
    localStorage.setItem('cliora:remote-target', 'host-demo');
    const host = { id: 'host-demo', name: '演示主机', host: '203.0.113.20', port: 22, user: 'demo', authMethod: 'key', identityFile: '', sshConfig: null, defaultPath: '/srv/demo', enabled: true, createdAt: 1, updatedAt: 1 };
    const internals = (window as any).__TAURI_INTERNALS__;
    const local = internals.invoke;
    internals.transformCallback = () => 1;
    const probes: Record<string, unknown> = {
      demo_1: { installed: true, version: '1.0.0' }, demo_2: { installed: true, version: '0.8.0' }, demo_3: { installed: false, version: null },
    };
    const probe = (toolId: string) => ({ targetId: host.id, toolId, executable: toolId, detail: null, ...(probes[toolId] as object) });
    internals.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'get_bootstrap') { const value = await local(command, args); return { ...value, preferences: { ...value.preferences, remote_ssh_enabled: true } }; }
      if (command === 'list_remote_targets') return [host];
      if (command === 'probe_remote_cli') return probe(args.toolId);
      if (command === 'probe_remote_clis') return (args.toolIds as string[]).filter(id => probes[id]).map(probe);
      if (command === 'get_remote_tool_store') return { profiles: [], common: null, currentFiles: {} };
      if (command === 'list_remote_projects') return [];
      if (command === 'cli_latest_version') return '1.0.0';
      return local(command, args);
    };
  });
  await page.goto('/');
  await openCli(page, 'Demo 01');
  const row = (id: number) => cliList(page).locator(`[data-tool-id="demo_${id}"]`);
  await expect(row(1)).toHaveAttribute('data-state', 'current');
  await expect(row(2)).toHaveAttribute('data-state', 'update');
  await expect(row(3)).toHaveAttribute('data-state', 'missing');
  // The host did not answer for this one.
  await expect(row(4)).toHaveAttribute('data-state', 'unknown');
  expect(await page.evaluate(() => (window as any).toolChecks.started)).toEqual([]);
});

test('background checks run two at a time and never hold up a switch', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  const catalog = numbered(30);
  await setup(page, catalog, Object.fromEntries(catalog.map(([id]) => [id, { hold: true }])));
  await page.goto('/');
  await openCli(page, 'Demo 01');
  await expect.poll(() => page.evaluate(() => (window as any).toolChecks.started.length)).toBe(2);
  await expect(cliItem(page, 'Demo 20')).toHaveAttribute('data-state', 'checking');
  // Both checks hang; other CLIs still open with their own data.
  for (const name of ['Demo 20', 'Demo 21']) {
    await cliItem(page, name).click();
    await expect(cliHeading(page, name)).toBeVisible();
    await expect(page.locator('[data-install-status]')).toContainText('1.0.0');
  }
  expect(await page.evaluate(() => (window as any).toolChecks.started.length)).toBe(2);
  await page.evaluate(() => { const checks = (window as any).toolChecks; const timer = setInterval(() => { checks.release.splice(0).forEach((go: () => void) => go()); if (checks.started.length >= 27) clearInterval(timer); }, 5); });
  await expect(cliItem(page, 'Demo 30')).toHaveAttribute('data-state', 'current');
  expect(await page.evaluate(() => (window as any).toolChecks.peak)).toBe(2);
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
  await palette.getByRole('combobox', { name: '搜索页面、工具或项目' }).fill('Codex');
  await palette.getByRole('option', { name: /Codex/ }).first().click();
  await expect(confirm).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await confirm.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Codex', level: 2 })).toBeVisible();
  await expect(cliItem(page, 'Codex')).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('an apply left in flight cannot disable or mislabel the next CLI', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.addInitScript(() => {
    const catalog = [['codex', 'Codex'], ['kimi_code', 'Kimi Code']];
    const profiles: Record<string, unknown[]> = {
      codex: [{ id: 'a-config', tool: 'codex', name: '配置 A', version: 1, revision: 'a1', inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { providerId: 'p', interfaceFormat: 'openai_responses', baseUrl: 'https://a.example.test/v1', model: 'a-model', secretRef: null, authEnvVar: null } }],
      kimi_code: [{ id: 'b-config', tool: 'kimi_code', name: '配置 B', version: 1, revision: 'b1', inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, connection: { providerId: 'p', interfaceFormat: 'openai_completions', baseUrl: 'https://b.example.test/v1', model: 'b-model', secretRef: null, authEnvVar: null } }],
    };
    Object.assign(window, {
      applyCalls: [] as string[],
      releaseApply: null as (() => void) | null,
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: catalog.map(item => item[0]), theme: 'system' }, tools: catalog.map(([id, name]) => ({ id, name })) };
        if (command === 'list_cli_adapters') return { registered: catalog.map(([id, name]) => ({ id, name, interfaceFormats: ['openai_completions'], management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false, projectPlugins: false } })), managedIds: catalog.map(item => item[0]), preservedUnknown: [] };
        if (command === 'get_registered_tool_workspace') return { probe: { tool: args.toolId, selectedPath: `/fixture/${args.toolId}`, installations: [], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_completions'], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' }, profiles: profiles[args.toolId] ?? [], binding: null, common: null, snapshots: [], recoveryNeeded: [], customPath: null };
        if (command === 'apply_registered_native_profile') {
          (window as any).applyCalls.push(args.profileId);
          await new Promise<void>(resolve => { (window as any).releaseApply = resolve; });
          return { transactionId: 'apply', changedFiles: [], status: 'written_for_next_session' };
        }
        if (['list_projects', 'list_accounts', 'list_usage_queries', 'list_usage_cache', 'usage_presets', 'list_mcp_definitions', 'list_skill_packages', 'list_library_items', 'list_history_sessions', 'list_portable_items', 'list_usage_samples'].includes(command)) return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command.startsWith('plugin:event|')) return 1;
        return null;
      } },
    });
  });
  await page.goto('/');
  await openCli(page, 'Codex');
  const codexRow = page.locator('[data-profile-id="a-config"]');
  await expect(codexRow).toBeVisible();
  await codexRow.getByRole('button', { name: '使用', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).applyCalls.length)).toBe(1);
  await expect(codexRow.getByRole('button', { name: '使用中', exact: true })).toBeDisabled();

  // Switching CLI while that write is still running must not carry its busy/applying state over.
  await openCli(page, 'Kimi Code');
  await expect(page.getByRole('heading', { name: 'Kimi Code', level: 2 })).toBeVisible();
  const kimiRow = page.locator('[data-profile-id="b-config"]');
  await expect(kimiRow).toBeVisible();
  await expect(page.locator('[data-profile-id="a-config"]')).toHaveCount(0);
  await expect(kimiRow).toContainText('配置 B');
  await expect(kimiRow.getByRole('button', { name: '使用中', exact: true })).toHaveCount(0);
  const use = kimiRow.getByRole('button', { name: '使用', exact: true });
  await expect(use).toBeEnabled();
  await page.evaluate(() => (window as any).releaseApply?.());
  await expect(use).toBeEnabled();
  // The next apply belongs to the CLI now on screen, not to the one that was left behind.
  await use.click();
  await expect.poll(() => page.evaluate(() => (window as any).applyCalls)).toEqual(['a-config', 'b-config']);
});

test('a state never takes the room of the CLI name, in English and on a narrow window', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cliora:language', 'en'));
  await setup(page, tools.slice(0, 5), { codex: { latest: '1.4.0' }, pi: { broken: true }, open_code: { missing: true } });
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  const card = (id: string) => page.locator(`[data-tool-list] [data-tool-id="${id}"]`);
  await expect(card('codex')).toHaveAttribute('data-state', 'update');
  await expect(card('codex')).toHaveAccessibleName(/Update available$/);
  for (const width of [720, 800, 900, 1160, 1440, 1920]) {
    await page.setViewportSize({ width, height: 780 });
    const cut = await page.locator('[data-tool-list] [data-tool-id]').evaluateAll((nodes) => nodes.flatMap((node) => {
      const name = node.querySelector<HTMLElement>('span > span')!;
      return name.scrollWidth > name.clientWidth || node.scrollWidth > node.clientWidth ? [`${(node as HTMLElement).dataset.toolId} ${name.clientWidth}/${name.scrollWidth}`] : [];
    }));
    expect(cut, `${width}`).toEqual([]);
  }
});
