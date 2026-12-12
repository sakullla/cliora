import type { Locator, Page } from '@playwright/test';
import { mock } from '../../scripts/capture-ui-mock.mjs';
import { expect, test } from './sharedPage';
import { openCli } from './cli-switcher';

// Layout regressions on the 工具 pages (quota, MCP, plugins, agents, memory), driven by the
// synthetic capture IPC. Browser geometry only; native platform acceptance is separate.

async function openTools(page: Page) {
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.addInitScript(mock, 'light');
  await page.goto('/');
  await expect(page.getByText('正在读取本机设置')).toBeHidden();
}

/** Visible quota metric blocks of a card: the parent of each progress bar plus its type styles. */
function metricBlocks(scope: Locator) {
  return scope.evaluate(root => [...root.querySelectorAll('progress')]
    .filter(bar => bar.getClientRects().length > 0)
    .map(bar => {
      const block = bar.parentElement!;
      const head = block.firstElementChild as HTMLElement;
      const label = getComputedStyle(head.firstElementChild as HTMLElement);
      const value = getComputedStyle(head.lastElementChild as HTMLElement);
      const style = getComputedStyle(block);
      return {
        border: style.borderTopWidth, padding: style.paddingTop, display: style.display,
        head: getComputedStyle(head).display, label: `${label.fontSize}/${label.fontWeight}`, value: `${value.fontSize}/${value.fontWeight}`,
        bar: Math.round(bar.getBoundingClientRect().height),
      };
    }));
}

test('quota blocks in one card share one layout, expanded or not', async ({ page }) => {
  await openTools(page);
  await openCli(page, 'Codex');
  const card = page.getByRole('region', { name: '工具' }).getByLabel('配置列表').locator('[data-profile-id="codex-work"]');
  await expect(card.getByText('25% 已用', { exact: true }).first()).toBeVisible();
  const collapsed = await metricBlocks(card);
  expect(collapsed.length).toBeGreaterThanOrEqual(2);
  // Expanding one query's details swaps its summary for the detailed readings; the
  // other query stays collapsed. Every visible block must still look the same.
  await card.locator('summary').filter({ hasText: /^额度详情/ }).first().click();
  await expect(card.getByText(/最近成功：/).first()).toBeVisible();
  const mixed = await metricBlocks(card);
  expect(mixed.length).toBeGreaterThanOrEqual(2);
  for (const block of mixed) expect(block).toEqual(collapsed[0]);
});

test('an MCP write conflict labels both columns and wraps JSON under its own indentation', async ({ page }) => {
  await openTools(page);
  await openCli(page, 'Codex');
  await page.getByRole('tab', { name: 'MCP', exact: true }).click();
  await page.getByRole('region', { name: 'MCP 服务器' }).getByRole('button', { name: '查看 filesystem', exact: true }).click();
  const details = page.getByRole('article', { name: 'filesystem' });
  await details.getByRole('button', { name: '编辑', exact: true }).click();
  await details.getByRole('textbox', { name: '名称' }).fill('filesystem-local');
  await page.evaluate(() => { (window as any).__captureMcpConflict = true; });
  await details.getByRole('button', { name: '保存', exact: true }).click();
  const preview = details.getByRole('group', { name: 'MCP 写入预览' });
  await expect(preview.locator('figcaption')).toHaveText(['本机', '待写入']);
  const current = preview.getByLabel('当前 MCP');
  const next = preview.getByLabel('本次 MCP 修改');
  await expect(current).toContainText('old-command');
  await expect(next).toContainText('@modelcontextprotocol/server-filesystem');
  const layout = await next.evaluate(pre => {
    const style = getComputedStyle(pre);
    const lines = [...pre.children] as HTMLElement[];
    // A value line inside the args array: two levels of JSON indentation.
    const nested = lines.find(line => line.textContent?.startsWith('    "'))!;
    const top = lines.find(line => line.textContent?.startsWith('  "'))!;
    return {
      wrap: style.whiteSpace, overflow: pre.scrollWidth - pre.clientWidth,
      // Wrapped continuation lines start under the line's own indentation, deeper for deeper lines.
      hangs: Number.parseFloat(getComputedStyle(nested).paddingLeft) > Number.parseFloat(getComputedStyle(top).paddingLeft),
      text: pre.textContent?.startsWith('{\n  "command"'),
    };
  });
  expect(layout).toEqual({ wrap: 'pre-wrap', overflow: 0, hangs: true, text: true });
  // The two sides sit next to each other at the desktop width.
  const [left, right] = await Promise.all([current.boundingBox(), next.boundingBox()]);
  expect(right!.x).toBeGreaterThan(left!.x + left!.width - 1);
});

test('list footers use the same small controls on the plugin and agent pages', async ({ page }) => {
  await openTools(page);
  await openCli(page, 'Claude Code');
  const footer = (name: string) => page.getByRole('group', { name, exact: true });
  const measure = (group: Locator) => group.evaluate(root => [...root.children].map(child => {
    const element = child as HTMLElement;
    if (element.tagName === 'DETAILS') {
      const summary = element.querySelector('summary')!;
      const style = getComputedStyle(element);
      return { kind: 'details', height: Math.round(summary.getBoundingClientRect().height), font: getComputedStyle(summary).fontSize, border: style.borderTopWidth };
    }
    return { kind: 'chip', height: Math.round(element.getBoundingClientRect().height), font: getComputedStyle(element).fontSize, border: '' };
  }));
  await page.getByRole('tab', { name: '插件', exact: true }).click();
  const plugins = await measure(footer('兼容性与加载说明'));
  await page.getByRole('tab', { name: 'Agents', exact: true }).click();
  const agents = await measure(footer('原生格式与加载说明'));
  const all = [...plugins, ...agents];
  expect(plugins.some(item => item.kind === 'chip') && plugins.some(item => item.kind === 'details')).toBe(true);
  expect(agents.some(item => item.kind === 'chip') && agents.some(item => item.kind === 'details')).toBe(true);
  for (const item of all) expect({ height: item.height, font: item.font }).toEqual({ height: all[0].height, font: all[0].font });
  for (const item of all.filter(entry => entry.kind === 'details')) expect(item.border).toBe('0px');
});

test('the memory view keeps the registry icon of the CLI shown on its other tabs', async ({ page }) => {
  await page.addInitScript(() => {
    const registered = [{
      id: 'claude_code', name: 'Claude Code', interfaceFormats: [], projectModelOverride: false, yoloAvailable: false, launchForm: 'terminal',
      nativeConfig: { state: 'available', reason: '' }, launch: { state: 'planned', reason: '' }, resume: { state: 'planned', reason: '' },
      resources: { state: 'planned', reason: '' }, history: { state: 'planned', reason: '' },
      management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false, projectPlugins: false, memory: { scope: { global: false, project: true }, targets: ['project'], operations: ['list', 'open'] } },
    }];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['claude_code'], theme: 'light', tool_icons: {} }, tools: [{ id: 'claude_code', name: 'Claude Code' }] };
          if (command === 'list_cli_adapters') return { registered, managedIds: ['claude_code'], preservedUnknown: [] };
          if (command === 'get_registered_tool_workspace' || command === 'get_registered_tool_context') return { effectiveContextId: null, probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '' }, interfaceFormats: [], installUrl: '', upgradeHint: '', dependencies: [], installCommand: null, upgradeCommand: null, providerPresets: [] }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
          if (command === 'list_all_memories') return { toolId: 'claude_code', entries: [], failedSources: [], stores: [], switchShared: true };
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          if (command.startsWith('list_')) return [];
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  const icon = page.locator('[data-workspace-chrome] h2 img').first();
  await expect(icon).toBeVisible();
  const declared = await icon.getAttribute('src');
  expect(declared).toBeTruthy();
  await page.getByRole('tab', { name: '记忆', exact: true }).click();
  await expect(page.getByRole('region', { name: '记忆' })).toBeVisible();
  await expect(page.locator('[data-workspace-chrome] h2 img').first()).toHaveAttribute('src', declared!);
});
