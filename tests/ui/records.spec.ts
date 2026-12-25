import { FEEDBACK_NOW, installFeedbackOverrides, RECORDS_QUERY, redesignRecords } from '../../scripts/capture-feedback-fixtures.mjs';
import { mock as uiMock } from '../../scripts/capture-ui-mock.mjs';
import { qoderHistoryFixtures } from '../../scripts/capture-workflow-fixtures.mjs';
import { expect, freshPage, test } from './sharedPage';
import { cliItem } from './cli-switcher';

type Totals = { requests: number; usageRecords: number; unknownRequestRecords: number; sessions: number; input: number; cacheRead: number; cacheWrite: number; output: number; total: number; cost: number | null; unpricedTokens: number };
const totals = (input: number, cacheRead: number, cacheWrite: number, output: number, extra: Partial<Totals> = {}): Totals => ({
  requests: 0, usageRecords: extra.requests ?? 0, unknownRequestRecords: 0, sessions: 0, input, cacheRead, cacheWrite, output, total: input + cacheRead + cacheWrite + output, cost: null, unpricedTokens: 0, ...extra,
});
const emptyReport = () => ({
  generatedAt: 0, from: null, to: null, bucket: 'day', currency: 'USD', totals: totals(0, 0, 0, 0), previous: null, timeline: [],
  byModel: [], byTool: [], byProject: [], topSessions: [], models: [], untimedRequests: 0, duplicateRequests: 0,
  partialSessions: 0, staleSessions: 0, mixedCurrency: false, latestEventAt: null, priceSources: [], scans: [],
});
/** Today's report: 24 hourly buckets with all usage at 09:00. */
function todayReport() {
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const start = midnight.getTime();
  const hour = 3_600_000;
  const sum = totals(200_000, 900_000, 50_000, 50_000, { requests: 40, sessions: 2, cost: 1.5, unpricedTokens: 260_000 });
  return {
    ...emptyReport(), generatedAt: start + 10 * hour, from: start, to: start + 24 * hour, bucket: 'hour', totals: sum,
    previous: { from: start - 24 * hour, to: start - 14 * hour, totals: totals(100_000, 800_000, 50_000, 50_000, { requests: 30, sessions: 1, cost: 1 }) },
    timeline: Array.from({ length: 24 }, (_, index) => ({ start: start + index * hour, end: start + (index + 1) * hour, totals: index === 9 ? sum : totals(0, 0, 0, 0) })),
    byModel: [
      { key: 'codex\u001fgpt-6-astra', label: 'gpt-6-astra', toolId: 'codex', model: 'gpt-6-astra', projectId: null, priced: true, totals: totals(150_000, 700_000, 50_000, 40_000, { requests: 30, sessions: 2, cost: 1.5 }) },
      { key: 'codex\u001fglm-5.3', label: 'glm-5.3', toolId: 'codex', model: 'glm-5.3', projectId: null, priced: false, totals: totals(50_000, 200_000, 0, 10_000, { requests: 10, sessions: 1, unpricedTokens: 260_000 }) },
    ],
    byTool: [{ key: 'codex', label: 'codex', toolId: 'codex', model: null, projectId: null, priced: true, totals: sum }],
    byProject: [{ key: 'dir:c:\\project', label: 'project', toolId: null, model: null, projectId: null, priced: true, totals: sum }],
    topSessions: [{ id: 'key-b', toolId: 'codex', title: 'Second session', model: 'gpt-6-astra', updatedAt: start + 9 * hour, totals: sum }],
    models: ['glm-5.3', 'gpt-6-astra'],
  };
}

test('records show the index before scanning and reuse a fresh usage report until refresh', async ({ page }) => {
  await page.addInitScript((report) => {
    const state = { scans: 0, reports: 0, lists: 0, listReady: false, releaseList: () => {}, releaseScan: () => {}, offset: 0 };
    const session = { id: 'indexed', toolId: 'codex', nativeId: null, title: 'Indexed session', cwd: 'C:/fixture', model: null, projectId: null as string | null, startedAt: 1, updatedAt: 1, favorite: false, partial: false, stale: false, messageCount: 0, usageCount: 0 };
    (window as unknown as { __loadProbe: typeof state }).__loadProbe = state;
    const now = Date.now.bind(Date);
    Date.now = () => now() + state.offset;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects') return [{ id: 'project-a', name: 'Fixture', path: 'C:/fixture', available: true, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
        if (command === 'list_history_prices') return [];
        if (command === 'list_history_sessions') {
          if (args.filter.limit) return [{ ...session }];
          state.lists++;
          if (!state.listReady) await new Promise<void>(resolve => { state.releaseList = () => { state.listReady = true; resolve(); }; });
          return [{ ...session }];
        }
        if (command === 'get_history_session') return { session: { ...session }, messages: [], usage: [], resumeReason: 'fixture' };
        if (command === 'set_history_favorite') { session.favorite = args.favorite; return null; }
        if (command === 'set_history_project') { session.projectId = args.projectId; return null; }
        if (command === 'refresh_history') { state.scans++; await new Promise<void>(resolve => { state.releaseScan = resolve; }); return []; }
        if (command === 'get_usage_report') { state.reports++; return report; }
        if (command === 'get_history_scan_progress') return { running: true, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, emptyReport());
  const probe = () => page.evaluate(() => {
    const state = (window as unknown as { __loadProbe: { scans: number; reports: number } }).__loadProbe;
    return { scans: state.scans, reports: state.reports };
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await expect(page.locator('main').getByLabel('会话列表').getByRole('status').filter({ hasText: '正在加载会话…' })).toBeVisible();
  expect(await probe()).toEqual({ scans: 0, reports: 0 });
  await page.evaluate(() => (window as unknown as { __loadProbe: { releaseList: () => void } }).__loadProbe.releaseList());
  await expect.poll(async () => (await probe()).scans).toBe(1);
  expect(await page.evaluate(() => (window as any).__loadProbe.lists)).toBe(1);
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  await expect.poll(async () => (await probe()).reports).toBe(1);
  await expect(page.getByRole('button', { name: '设置估算价格', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: /^会话/ }).click();
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  expect((await probe()).reports).toBe(1);
  await page.evaluate(() => (window as unknown as { __loadProbe: { releaseScan: () => void } }).__loadProbe.releaseScan());
  await expect.poll(async () => (await probe()).reports).toBe(2);
  await page.getByRole('tab', { name: /^会话/ }).click();
  await page.evaluate(() => { (window as unknown as { __loadProbe: { offset: number } }).__loadProbe.offset = 61_000; });
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  await expect.poll(async () => (await probe()).reports).toBe(3);
  await page.getByRole('tab', { name: /^会话/ }).click();
  await page.getByRole('button', { name: '收藏会话', exact: true }).click();
  await expect(page.getByRole('button', { name: '取消收藏', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  await expect.poll(async () => (await probe()).reports).toBe(4);
  await page.getByRole('tab', { name: /^会话/ }).click();
  await page.locator('[data-reader-more] > summary').click();
  await page.getByRole('combobox', { name: '关联会话项目' }).selectOption('project-a');
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  await expect.poll(async () => (await probe()).reports).toBe(5);
});

test('a recent saved scan index skips the opening scan', async ({ page }) => {
  await page.addInitScript(({ scannedAt }) => {
    const state = { scans: 0 };
    const session = { id: 'indexed', toolId: 'codex', nativeId: null, title: 'Indexed session', cwd: 'C:/fixture', model: null, projectId: null, startedAt: 1, updatedAt: 1, favorite: false, partial: false, stale: false, messageCount: 0, usageCount: 0 };
    (window as unknown as { __scanProbe: typeof state }).__scanProbe = state;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices') return [];
        if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt, sourceCount: 2, failedCount: 0, incomplete: false, detail: '' }];
        if (command === 'list_history_sessions') return [{ ...session }];
        if (command === 'get_history_session') return { session: { ...session }, messages: [], usage: [], resumeReason: 'fixture' };
        if (command === 'refresh_history') { state.scans++; return []; }
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, { scannedAt: Date.now() - 5_000 });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await expect(page.getByRole('button', { name: /Indexed session/ })).toBeVisible();
  // Deliberate window: no scan may start behind the index.
  await page.waitForTimeout(400);
  expect(await page.evaluate(() => (window as unknown as { __scanProbe: { scans: number } }).__scanProbe.scans)).toBe(0);
});

test('an expired saved scan index still discovers new native logs', async ({ page }) => {
  await page.addInitScript(({ scannedAt }) => {
    const state = { scans: 0 };
    const session = { id: 'indexed', toolId: 'codex', nativeId: null, title: 'Indexed session', cwd: 'C:/fixture', model: null, projectId: null, startedAt: 1, updatedAt: 1, favorite: false, partial: false, stale: false, messageCount: 0, usageCount: 0 };
    (window as unknown as { __scanProbe: typeof state }).__scanProbe = state;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices') return [];
        if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt, sourceCount: 2, failedCount: 0, incomplete: false, detail: '' }];
        if (command === 'list_history_sessions') return [{ ...session }];
        if (command === 'get_history_session') return { session: { ...session }, messages: [], usage: [], resumeReason: 'fixture' };
        if (command === 'refresh_history') { state.scans++; return []; }
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, { scannedAt: Date.now() - 60_000 });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __scanProbe: { scans: number } }).__scanProbe.scans)).toBe(1);
});

test('records only lists managed CLIs and scopes session reads to them', async ({ page }) => {
  await page.addInitScript((report) => {
    const filters: Array<Record<string, unknown>> = [];
    Object.assign(window, {
      isTauri: true,
      __historyFilters: filters,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['claude_code'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }, { id: 'claude_code', name: 'Claude Code' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: true, history: { state: 'available', reason: '' } }, { id: 'claude_code', name: 'Claude Code', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['claude_code'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history') return [];
        if (command === 'list_history_sessions') { filters.push(args.filter); return []; }
        if (command === 'get_usage_report') return report;
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, emptyReport());
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('button', { name: '筛选', exact: true }).click();
  await page.getByLabel('筛选工具').click();
  const list = page.getByRole('listbox', { name: '筛选工具' });
  await expect(list.getByRole('option')).toHaveCount(2);
  await expect(list.getByRole('option', { name: 'Claude Code' })).toBeVisible();
  await expect(list.getByRole('option', { name: 'Codex' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect.poll(() => page.evaluate(() => {
    const filters = (window as typeof window & { __historyFilters: Array<{ tools?: string[] }> }).__historyFilters;
    return filters.length > 0 && JSON.stringify(filters[filters.length - 1].tools) === JSON.stringify(['claude_code']);
  })).toBe(true);
});

test('records keep search, show native resume command and only launch on request', async ({ page }) => {
  await page.addInitScript((report) => {
    const records: Array<Record<string, any>> = [
      { id: 'record-a', toolId: 'codex', nativeId: '1111-2222', title: 'Review change', cwd: 'C:\\project', model: 'gpt-6-astra', projectId: null, startedAt: 1790668800000, updatedAt: 1790668800000, favorite: false, partial: false, stale: false, messageCount: 2, usageCount: 1 },
      { id: 'record-b', toolId: 'codex', nativeId: null, title: 'Incomplete record', cwd: null, model: null, projectId: null, startedAt: null, updatedAt: null, favorite: false, partial: true, stale: false, messageCount: 1, usageCount: 0 },
      ...Array.from({ length: 16 }, (_, index) => ({ id: `record-long-${index}`, toolId: 'codex', nativeId: null, title: `解决区域截图选择录屏没办法操作录取画面以及录屏控制栏看不到按钮只有取消 ${index}`, cwd: 'C:\\project', model: 'glm-5.3', projectId: null, startedAt: 1790668800000, updatedAt: 1790668800000 - index, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 })),
    ];
    const launches: Array<Record<string, unknown>> = [];
    const clipboard: string[] = [];
    const control = { delayYolo: false, pending: [] as Array<() => void> };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { clipboard.push(value); } } });
    Object.assign(window, {
      isTauri: true, __recordLaunches: launches, __recordClipboard: clipboard, __recordControl: control, __reportFilters: [] as unknown[],
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: true, interfaceFormats: [], history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects') return [{ id: 'project-new', name: 'New project', path: 'C:\\new-project', available: true, preferredTool: 'codex', lastOpened: 0, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
        if (command === 'refresh_history') return [{ toolId: 'codex', scannedAt: 1, sourceCount: 2, failedCount: 0, incomplete: false, detail: '' }];
        if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: 1, sourceCount: 2, failedCount: 0, incomplete: false, detail: '' }];
        if (command === 'list_history_prices') return [];
        if (command === 'list_history_sessions') return records.filter((item) =>
          (!args.filter.search || item.title.toLowerCase().includes(args.filter.search.toLowerCase()))
          && (!args.filter.favoriteOnly || item.favorite));
        if (command === 'get_history_session') {
          const session = records.find((item) => item.id === args.id);
          const messages = [
            { id: 'm1', role: 'user', text: 'Review change', timestamp: 1790668800000 },
            ...Array.from({ length: 24 }, (_, index) => ({ id: `pad-${index}`, role: 'user', text: `历史正文需要整栏滚动 ${index}`, timestamp: 1790668800000 })),
            { id: 'm2', role: 'assistant', text: `Looks good.\n${'历史正文需要整栏滚动。'.repeat(70)}`, timestamp: 1790668801000 },
          ];
          return { session, messages, usage: [], resumeReason: session?.nativeId ? null : '原始记录没有可验证的恢复 ID' };
        }
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'set_history_favorite') { const item = records.find((value) => value.id === args.id); if (item) item.favorite = args.favorite; return null; }
        if (command === 'set_history_project') { const item = records.find((value) => value.id === args.id); if (item) item.projectId = args.projectId; return null; }
        if (command === 'get_usage_report') { (window as typeof window & { __reportFilters?: unknown[] }).__reportFilters?.push(args.filter); return report; }
        if (command === 'copy_history_resume_command') {
          const text = `Set-Location -LiteralPath '${records.find((item) => item.id === args.id)?.projectId ? 'C:\\new-project' : 'C:\\project'}'; & 'codex' ${args.mode === 'yolo' ? "'--yolo' " : ''}'resume' '1111-2222'`;
          if (args.mode === 'yolo' && control.delayYolo) return new Promise((resolve) => { control.pending.push(() => resolve(text)); });
          return text;
        }
        if (command === 'resume_history_session') { launches.push(args); return { toolId: 'codex', projectId: null, mode: args.mode, terminal: 'power_shell', status: 'terminal_requested' }; }
        if (command === 'get_tray_status') return { available: false, error: null };
        throw new Error(`Unexpected IPC: ${command}`);
      } },
    });
  }, todayReport());
  await page.goto('/');
  const navigation = page.getByRole('navigation', { name: '页面' });
  await navigation.getByRole('button', { name: '记录' }).click();
  await expect(page.getByRole('button', { name: /Review change/ })).toBeVisible();
  await expect(page.getByText('全部会话')).toBeVisible();
  const listLayout = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('[aria-label="会话列表"] button[data-session-id]')];
    const boxes = buttons.map((button) => button.getBoundingClientRect());
    const overlaps = boxes.slice(1).filter((box, index) => box.top < boxes[index].bottom - 1).length;
    const title = buttons[2]?.querySelector('strong');
    const titleBox = title?.getBoundingClientRect();
    const lineHeight = title ? Number.parseFloat(getComputedStyle(title).lineHeight) : 0;
    return { count: buttons.length, overlaps, minHeight: Math.min(...boxes.map((box) => box.height)), titleLines: titleBox && lineHeight ? titleBox.height / lineHeight : 0 };
  });
  expect(listLayout.count).toBeGreaterThan(8);
  expect(listLayout.overlaps).toBe(0);
  expect(listLayout.minHeight).toBeGreaterThanOrEqual(44);
  // A row is two lines and never more: a long title is cut.
  expect(listLayout.minHeight).toBeLessThanOrEqual(48);
  expect(listLayout.titleLines).toBeLessThanOrEqual(1.05);
  // The common filter stays directly reachable; the advanced controls open on request.
  await expect(page.getByText('全部会话 18', { exact: true })).toBeVisible();
  const filterBar = page.getByRole('group', { name: '会话筛选' });
  await expect(filterBar.getByRole('button', { name: '只看收藏', exact: true })).toHaveAttribute('aria-pressed', 'false');
  const filterRow = await filterBar.evaluate((bar) => {
    const controls = [...bar.querySelectorAll<HTMLElement>('input, button[data-select-trigger], [aria-pressed], [aria-expanded]:not([data-select-trigger])')]
      .filter((control) => { const box = control.getBoundingClientRect(); return box.width > 0 && box.height > 0; });
    const barBox = bar.parentElement!.getBoundingClientRect();
    const boxes = controls.map((control) => control.getBoundingClientRect());
    return {
      names: controls.map((control) => control.getAttribute('aria-label') ?? control.textContent?.replace(/[☆★]/g, '').trim()),
      oneRow: boxes.every((box) => Math.abs((box.top + box.bottom) - (boxes[0].top + boxes[0].bottom)) < 4),
      leftToRight: boxes.every((box, index) => index === 0 || box.left > boxes[index - 1].left),
      inside: boxes.every((box) => box.left >= barBox.left - 1 && box.right <= barBox.right + 1),
    };
  });
  expect(filterRow).toEqual({ names: ['只看收藏', '筛选'], oneRow: true, leftToRight: true, inside: true });
  await expect(filterBar.getByRole('button', { name: '时间范围', exact: true })).toBeHidden();
  await filterBar.getByRole('button', { name: '筛选', exact: true }).click();
  await expect(filterBar.getByRole('button', { name: '时间范围', exact: true })).toBeVisible();
  await expect(filterBar.getByRole('button', { name: '筛选项目', exact: true })).toBeVisible();
  await expect(filterBar.getByRole('button', { name: '筛选模型', exact: true })).toBeVisible();
  await expect(page.getByLabel('原生恢复命令')).toContainText("'resume' '1111-2222'");
  await expect(page.getByLabel('原生恢复命令')).toBeHidden();
  await page.locator('[data-reader-more] > summary').click();
  await page.getByText('查看恢复命令', { exact: true }).click();
  const scrollSplit = await page.evaluate(() => {
    const list = document.querySelector('main [aria-label="会话列表"]');
    const transcript = document.querySelector('[aria-label="会话正文"]');
    const detail = transcript?.parentElement;
    const command = document.querySelector('[aria-label="原生恢复命令"]');
    const main = document.getElementById('main');
    if (!list || !transcript || !detail || !command || !main || !(detail instanceof HTMLElement)) return null;
    const before = list.scrollTop;
    const commandTop = command.getBoundingClientRect().top;
    detail.scrollTop = detail.scrollHeight;
    const commandAfter = command.getBoundingClientRect().top;
    // The session menu hangs from the sticky bar, so it stays while the conversation scrolls under it.
    const stays = detail.scrollTop > 0 && commandAfter === commandTop;
    detail.scrollTop = 0;
    transcript.dispatchEvent(new WheelEvent('wheel', { deltaY: 240, bubbles: true, cancelable: true }));
    return {
      main: getComputedStyle(main).overflowY,
      list: getComputedStyle(list).overflowY,
      detail: getComputedStyle(detail).overflowY,
      transcript: getComputedStyle(transcript).overflowY,
      chained: list.scrollTop !== before,
      stays,
    };
  });
  expect(scrollSplit).toEqual({ main: 'hidden', list: 'auto', detail: 'auto', transcript: 'visible', chained: false, stays: true });
  const resumeOutside = page.getByRole('button', { name: '在外部终端继续' });
  await expect(resumeOutside).toBeVisible();
  await expect(resumeOutside).toHaveAttribute('data-variant', 'primary');
  const exportDetails = page.locator('details').filter({ has: page.locator('summary[aria-label="更多"]') });
  await expect(exportDetails).toHaveCount(1);
  await page.locator('[data-reader-more] > summary').click();
  await expect(exportDetails).not.toHaveAttribute('open');
  await expect(exportDetails.getByRole('button', { name: '导出 Markdown' })).toBeHidden();
  expect(await resumeOutside.evaluate((button) => !!button.closest('details'))).toBe(false);
  await page.locator('[data-reader-more] > summary').click();
  await page.evaluate(() => { (window as typeof window & { __recordControl: { delayYolo: boolean } }).__recordControl.delayYolo = true; });
  await page.getByRole('combobox', { name: '恢复模式' }).selectOption('yolo');
  await expect(page.getByLabel('原生恢复命令')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '复制命令' })).toHaveCount(0);
  await page.getByRole('combobox', { name: '恢复模式' }).selectOption('normal');
  await page.evaluate(() => {
    const control = (window as typeof window & { __recordControl: { delayYolo: boolean; pending: Array<() => void> } }).__recordControl;
    control.delayYolo = false;
    control.pending.splice(0).forEach((resolve) => resolve());
  });
  await expect(page.getByLabel('原生恢复命令')).not.toContainText("'--yolo'");
  await page.getByRole('combobox', { name: '恢复模式' }).selectOption('yolo');
  await expect(page.getByLabel('原生恢复命令')).toContainText("'--yolo'");
  await page.getByRole('combobox', { name: '关联会话项目' }).selectOption('project-new');
  await expect(page.getByLabel('原生恢复命令')).toContainText('C:\\new-project');
  await page.getByRole('button', { name: '复制命令' }).click();
  expect(await page.evaluate(() => (window as typeof window & { __recordLaunches: unknown[] }).__recordLaunches)).toHaveLength(0);
  expect(await page.evaluate(() => (window as typeof window & { __recordClipboard: string[] }).__recordClipboard[0])).toContain("'--yolo'");
  await page.getByRole('button', { name: '在外部终端继续' }).click();
  expect(await page.evaluate(() => (window as typeof window & { __recordLaunches: Array<Record<string, unknown>> }).__recordLaunches)).toEqual([{ id: 'record-a', mode: 'yolo' }]);
  await page.getByRole('textbox', { name: '搜索会话' }).fill('Review');
  await navigation.getByRole('button', { name: '首页' }).click();
  await navigation.getByRole('button', { name: '记录' }).click();
  await expect(page.getByRole('textbox', { name: '搜索会话' })).toHaveValue('Review');
  await expect(page.getByText('命中 1 / 共 18')).toBeVisible();
  await page.getByRole('tab', { name: '用量' }).click();
  const summary = page.getByRole('region', { name: '用量概览' });
  await expect(summary).toContainText('1.2M');
  await expect(summary).toContainText('↑ 20%');
  await expect(summary).toContainText('较昨日同时段');
  await expect(summary).toContainText('$1.50');
  // The unpriced share is stated once, in the data-boundary bar, not again inside the cost card.
  await expect(page.getByRole('group', { name: '数据边界' }).getByText('22% 的 token 没有价格', { exact: true })).toHaveCount(1);
  await expect(summary).not.toContainText('未定价');
  const reportFilter = await page.evaluate(() => {
    const filters = (window as typeof window & { __reportFilters: Array<{ search: string | null; favoriteOnly: boolean }> }).__reportFilters;
    return filters[filters.length - 1];
  });
  expect(reportFilter.search).toBe('Review');
  expect(reportFilter.favoriteOnly).toBe(false);
  const ranking = page.getByRole('list', { name: '按模型用量明细' });
  await expect(ranking.getByRole('listitem')).toHaveCount(2);
  await expect(ranking.getByRole('button', { name: '定价', exact: true })).toHaveCount(1);
  await ranking.getByRole('button', { name: '定价', exact: true }).click();
  const priceDialog = page.getByRole('dialog', { name: '设置估算价格' });
  await expect(priceDialog.getByLabel('价格模型')).toHaveValue('glm-5.3');
  await expect(priceDialog.getByRole('button', { name: '保存价格' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '设置估算价格', exact: true }).click();
  await expect(priceDialog.getByLabel('价格工具')).toBeVisible();
  await expect(priceDialog.getByLabel('价格模型')).toHaveValue('');
});

test('records count never shows more hits than the total when a filtered batch outgrows a stale total', async ({ page }) => {
  await page.addInitScript(() => {
    const base = (index: number) => ({ id: `record-${index}`, toolId: 'codex', nativeId: null, title: `Session ${index}`, cwd: null, model: null, projectId: null, startedAt: 1790668800000, updatedAt: 1790668800000, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 });
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: false, interfaceFormats: [], history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history') return [];
        // The unfiltered load saw two sessions; the search happens after the index grew to three.
        if (command === 'list_history_sessions') return args.filter.search ? [base(1), base(2), base(3)] : [base(1), base(2)];
        if (command === 'get_usage_report') return { tools: [], models: [], rows: [], comparisons: [], trend: null, untimedRecords: 0, totals: { sessions: 0, messages: 0, requests: 0, requestCount: null, inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, costUsd: null } };
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('textbox', { name: '搜索会话' }).fill('Session');
  await expect(page.getByText('命中 3 / 共 3')).toBeVisible();
});

test('the empty session list shares the empty state heading spec and localizes unindexed tool notes', async ({ page }) => {
  await page.addInitScript((report) => {
    const stored = () => sessionStorage.getItem('test.records-language');
    const bootstrap = () => ({ preferences: { schema_version: 1, managed_tools: ['codex', 'qoder_cn'], theme: 'system', language: stored() }, tools: [{ id: 'codex', name: 'Codex' }, { id: 'qoder_cn', name: 'Qoder CN' }] });
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return bootstrap();
        if (command === 'set_language') { sessionStorage.setItem('test.records-language', String(args.language)); return bootstrap(); }
        if (command === 'list_cli_adapters') return { registered: [
          { id: 'codex', name: 'Codex', history: { state: 'available', reason: '' } },
          { id: 'qoder_cn', name: 'Qoder CN', history: { state: 'unsupported', reason: 'native session history not provided' } },
        ], managedIds: ['codex', 'qoder_cn'], preservedUnknown: [] };
        if (['list_projects', 'list_history_prices', 'list_history_scans', 'refresh_history', 'list_history_sessions'].includes(command)) return [];
        if (command === 'get_usage_report') return report;
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, emptyReport());
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  const heading = page.getByRole('heading', { name: '从第一段会话开始' });
  await expect(heading).toBeVisible();
  // The local list empty title follows the shared EmptyState spec: the density's heading size, weight 600.
  const headingSpec = await heading.evaluate((node) => {
    const style = getComputedStyle(node);
    const root = getComputedStyle(document.documentElement);
    return { fontSize: style.fontSize, fontWeight: style.fontWeight, fsHeading: root.getPropertyValue('--fs-heading').trim(), fsBody: root.getPropertyValue('--fs-body').trim(), fwSemibold: root.getPropertyValue('--fw-semibold').trim() };
  });
  expect(headingSpec).toMatchObject({ fontSize: headingSpec.fsHeading, fontWeight: '600', fwSemibold: '600' });
  expect(parseFloat(headingSpec.fontSize)).toBeGreaterThan(parseFloat(headingSpec.fsBody));
  // The note under the empty title interpolates through i18n; zh separates tool and reason with a full-width colon.
  const list = page.locator('main').getByLabel('会话列表');
  await expect(list.getByText('Qoder CN：native session history not provided')).toBeVisible();
  // Switching the interface to English re-renders the same note with a half-width colon.
  await page.evaluate(() => { localStorage.setItem('cliora:language', 'en'); });
  await page.reload();
  await page.getByRole('navigation', { name: /页面|Pages/ }).getByRole('button', { name: /^(记录|Records)$/ }).click();
  await expect(page.getByRole('heading', { name: 'Start with your first session' })).toBeVisible();
  const englishList = page.getByLabel(/会话列表|Session list/);
  await expect(englishList.getByText('Qoder CN: native session history not provided')).toBeVisible();
  await expect(englishList.getByText('Qoder CN：native session history not provided')).toHaveCount(0);
});

test('usage dashboard splits tokens, follows rows into filters and opens heavy sessions', async ({ page }) => {
  await page.addInitScript((report) => {
    const records = [
      { id: 'key-a', toolId: 'codex', nativeId: '1111', title: 'First session', cwd: 'C:\\project', model: 'gpt-6-astra', projectId: null, startedAt: 1790668800000, updatedAt: 1790668800000, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 1 },
      { id: 'key-b', toolId: 'codex', nativeId: '2222', title: 'Second session', cwd: 'C:\\project', model: 'gpt-6-astra', projectId: null, startedAt: 1790668700000, updatedAt: 1790668700000, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 1 },
    ];
    const filters: Array<Record<string, unknown>> = [];
    Object.assign(window, {
      isTauri: true,
      __reportFilters: filters,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: false, interfaceFormats: [], history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history') return [];
        if (command === 'list_history_sessions') return records.filter((item) => !args.filter.search || item.title.includes(args.filter.search));
        if (command === 'get_history_session') return { session: records.find((item) => item.id === args.id), messages: [], usage: [], resumeReason: '原始记录没有可验证的恢复 ID' };
        if (command === 'get_usage_report') { filters.push(args.filter); return report; }
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, todayReport());
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  const first = page.getByRole('button', { name: /First session/ });
  const second = page.getByRole('button', { name: /Second session/ });
  await expect(first).toBeVisible();
  await first.focus();
  await page.keyboard.press('ArrowDown');
  await expect(second).toBeFocused();
  await page.keyboard.press('Home');
  await expect(first).toBeFocused();
  await page.setViewportSize({ width: 640, height: 850 });
  await first.click();
  await expect(page.locator('main').getByLabel('会话列表')).toBeHidden();
  await page.getByRole('button', { name: '← 返回会话列表' }).click();
  await expect(first).toBeFocused();
  await expect(page.locator('main').getByLabel('会话列表')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.getByRole('textbox', { name: '搜索会话' }).fill('First');
  await expect(second).toHaveCount(0);

  await page.getByRole('tab', { name: '用量' }).click();
  await expect(page.getByRole('radio', { name: '今天' })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('radio', { name: '今天' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: '昨天' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Home');
  await expect(page.getByRole('radio', { name: '今天' })).toBeFocused();
  const lastFilter = () => page.evaluate(() => {
    const filters = (window as typeof window & { __reportFilters: Array<{ fromMs: number | null; toMs: number | null; model: string | null }> }).__reportFilters;
    return filters[filters.length - 1];
  });
  const midnight = await page.evaluate(() => { const date = new Date(); date.setHours(0, 0, 0, 0); return date.getTime(); });
  await expect.poll(async () => (await lastFilter())?.fromMs).toBe(midnight);
  const composition = page.getByRole('group', { name: 'token 构成' });
  await expect(composition).toContainText('新输入');
  await expect(composition).toContainText('缓存读取');
  await expect(composition).toContainText('75%');
  await expect(page.getByText('缓存命中', { exact: true }).locator('..')).toContainText('78%');

  const chart = page.getByRole('group', { name: /用量趋势/ });
  await chart.focus();
  await page.keyboard.press('Home');
  await expect(chart.getByRole('status')).toContainText('00:00–01:00');
  for (let step = 0; step < 9; step++) await page.keyboard.press('ArrowRight');
  await expect(chart.getByRole('status')).toContainText('1.2M');
  await expect(chart.getByRole('status')).not.toContainText('1,200,000');
  await expect(chart.getByRole('status')).toContainText('40 次');
  // The peak dot sits just above the tallest bar, not at the top of the plot.
  const peak = await chart.evaluate((element) => {
    const column = element.querySelector('[data-peak]')!;
    const mark = column.querySelector('i')!.getBoundingClientRect();
    const stack = column.lastElementChild!.getBoundingClientRect();
    return { gap: stack.top - mark.bottom, plotTop: column.getBoundingClientRect().top, markTop: mark.top, stackHeight: stack.height, columnHeight: column.getBoundingClientRect().height };
  });
  expect(peak.gap).toBeGreaterThanOrEqual(0);
  expect(peak.gap).toBeLessThanOrEqual(8);
  if (peak.stackHeight < peak.columnHeight - 20) expect(peak.markTop).toBeGreaterThan(peak.plotTop);
  // Search and the three selects share one line under the range presets.
  const filterTops = await page.evaluate(() => [...document.querySelectorAll('[class*="headerFilters"] > *')].map((node) => Math.round(node.getBoundingClientRect().top)));
  expect(filterTops).toHaveLength(4);
  expect(new Set(filterTops).size).toBe(1);
  await page.getByRole('radiogroup', { name: '趋势指标' }).getByRole('radio', { name: '费用', exact: true }).click();
  const trend = page.getByRole('region', { name: '用量趋势' });
  await expect(trend).toContainText('峰值 $1.50');
  await expect(trend).toContainText('估算费用不等于实际账单');

  await page.getByRole('list', { name: '按模型用量明细' }).getByRole('button', { name: /^gpt-6-astra/ }).click();
  await expect.poll(async () => (await lastFilter())?.model).toBe('gpt-6-astra');
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect.poll(async () => (await lastFilter())?.model).toBeNull();

  const beforeCustom = await lastFilter();
  await page.getByRole('radio', { name: '自定义', exact: true }).click();
  const dates = page.getByRole('dialog', { name: '自定义时间范围' });
  const days = dates.getByRole('button', { name: /^\d{4}-\d{2}-\d{2}$/ });
  const startDay = await days.nth(0).getAttribute('aria-label');
  const endDay = await days.nth(2).getAttribute('aria-label');
  await days.nth(0).click();
  await days.nth(2).click();
  expect(await lastFilter()).toEqual(beforeCustom);
  await dates.getByRole('button', { name: '应用范围' }).click();
  await expect(page.getByRole('radio', { name: '自定义', exact: true })).toHaveAttribute('aria-checked', 'true');
  const end = new Date(`${endDay}T00:00:00`); end.setDate(end.getDate() + 1);
  await expect.poll(lastFilter).toMatchObject({ fromMs: new Date(`${startDay}T00:00:00`).getTime(), toMs: end.getTime() });

  await page.getByRole('radio', { name: '近 7 天' }).click();
  const weekStart = await page.evaluate(() => { const date = new Date(); date.setHours(0, 0, 0, 0); date.setDate(date.getDate() - 6); return date.getTime(); });
  await expect.poll(async () => (await lastFilter())?.fromMs).toBe(weekStart);

  await page.getByRole('list', { name: '消耗最多的会话' }).getByRole('button', { name: /Second session/ }).click();
  await expect(page.getByRole('tab', { name: /会话/ })).toHaveAttribute('aria-selected', 'true');
  await expect(second).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('textbox', { name: '搜索会话' })).toHaveValue('');
  await page.getByRole('tab', { name: '用量' }).click();
  await expect(page.getByRole('radio', { name: '近 7 天' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('radiogroup', { name: '趋势指标' }).getByRole('radio', { name: '费用', exact: true })).toHaveAttribute('aria-checked', 'true');
  // Breakdown and metric switches are in-card radiogroups, not a second tab layer.
  await expect(page.getByRole('tabpanel', { name: '用量', exact: true }).getByRole('tablist')).toHaveCount(0);
  const dimensions = page.getByRole('radiogroup', { name: '分布维度' });
  await dimensions.getByRole('radio', { name: '模型', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(dimensions.getByRole('radio', { name: '工具', exact: true })).toBeFocused();
  await page.getByRole('list', { name: '按工具用量明细' }).getByRole('button', { name: /^Codex/ }).click();
  await expect(dimensions.getByRole('radio', { name: '工具', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByLabel('用量工具')).toContainText('Codex');
});

test('usage refresh failure keeps the last read visible and can retry with the same filters', async ({ page }) => {
  await page.addInitScript((report) => {
    Object.assign(window, {
      isTauri: true,
      __usageFailure: { fail: false },
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: false, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history' || command === 'list_history_sessions') return [];
        if (command === 'get_usage_report') {
          if ((window as typeof window & { __usageFailure: { fail: boolean } }).__usageFailure.fail) throw new Error('Read failed');
          return args.filter.model ? { ...report, totals: { ...report.totals, total: 940000 } } : report;
        }
        if (command === 'get_tray_status') return { available: false, error: null };
        return null;
      } },
    });
  }, todayReport());
  const failRead = (fail: boolean) => page.evaluate((value) => {
    (window as typeof window & { __usageFailure: { fail: boolean } }).__usageFailure.fail = value;
  }, fail);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('tab', { name: '用量' }).click();
  await expect(page.getByRole('region', { name: '用量概览' })).toContainText('1.2M');
  // Enter a model filter with a successful read, then fail a refresh of that same filter.
  await page.getByRole('list', { name: '按模型用量明细' }).getByRole('button', { name: /^gpt-6-astra/ }).click();
  await expect(page.getByRole('region', { name: '用量概览' })).toContainText('940K');
  await expect(page.getByLabel('用量模型')).toContainText('gpt-6-astra');
  await failRead(true);
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  // The failed same-filter refresh keeps the previous overview and names itself instead of reading as empty data.
  await expect(page.getByText('上次读取成功，刷新失败')).toBeVisible();
  await expect(page.getByRole('region', { name: '用量概览' })).toContainText('940K');
  await expect(page.getByText('这段时间没有模型调用')).toHaveCount(0);
  await failRead(false);
  await page.getByRole('button', { name: '重新加载用量' }).click();
  await expect(page.getByRole('region', { name: '用量概览' })).toContainText('940K');
  await expect(page.getByText('上次读取成功，刷新失败')).toHaveCount(0);
  await expect(page.getByLabel('用量模型')).toContainText('gpt-6-astra');
  // A changed filter cannot borrow the previous range's figures: the failed read is explicit.
  await failRead(true);
  await page.getByRole('radio', { name: '近 7 天' }).click();
  await expect(page.getByRole('heading', { name: '用量暂时没有读取成功' })).toBeVisible();
  await expect(page.getByRole('region', { name: '用量概览' })).toHaveCount(0);
  await expect(page.getByText('上次读取成功，刷新失败')).toHaveCount(0);
  await expect(page.getByText('这段时间没有模型调用')).toHaveCount(0);
});

test('usage failure with no earlier reading clears the dashboard and reloads in place', async ({ page }) => {
  await page.addInitScript((report) => {
    Object.assign(window, {
      isTauri: true,
      __usageFailure: { fail: true },
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: false, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history' || command === 'list_history_sessions') return [];
        if (command === 'get_usage_report') {
          if ((window as typeof window & { __usageFailure: { fail: boolean } }).__usageFailure.fail) throw new Error('Read failed');
          return report;
        }
        if (command === 'get_tray_status') return { available: false, error: null };
        return null;
      } },
    });
  }, todayReport());
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('tab', { name: '用量' }).click();
  // Nothing was read before, so the dashboard shows the failure instead of stale or empty figures.
  await expect(page.getByRole('heading', { name: '用量暂时没有读取成功' })).toBeVisible();
  await expect(page.getByRole('region', { name: '用量概览' })).toHaveCount(0);
  await page.evaluate(() => { (window as typeof window & { __usageFailure: { fail: boolean } }).__usageFailure.fail = false; });
  await page.getByRole('button', { name: '重新加载用量' }).click();
  await expect(page.getByRole('region', { name: '用量概览' })).toContainText('1.2M');
  await expect(page.getByRole('heading', { name: '用量暂时没有读取成功' })).toHaveCount(0);
});

test('filter scope bars keep their exit reachable at 900 and 640', async ({ page }) => {
  await page.addInitScript((report) => {
    const records = [
      { id: 'scope-a', toolId: 'codex', nativeId: '1', title: 'First session', cwd: 'C:\\project', model: 'gpt-6-astra', projectId: null, startedAt: 1790668800000, updatedAt: 1790668800000, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 1 },
      { id: 'scope-b', toolId: 'codex', nativeId: '2', title: 'Second session', cwd: 'C:\\project', model: 'gpt-6-astra', projectId: null, startedAt: 1790668700000, updatedAt: 1790668700000, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 1 },
    ];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: false, interfaceFormats: [], history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history') return [];
        if (command === 'list_history_sessions') return records.filter((item) => !args.filter.search || item.title.includes(args.filter.search));
        if (command === 'get_usage_report') return report;
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, todayReport());
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('textbox', { name: '搜索会话' }).fill('First');
  await page.getByRole('button', { name: '只看收藏' }).click();
  const clearAll = page.getByRole('button', { name: '清除全部筛选' });
  for (const width of [900, 640]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(clearAll).toBeVisible();
    await expect(clearAll).toBeInViewport();
  }
  await clearAll.click();
  await expect(page.getByRole('textbox', { name: '搜索会话' })).toHaveValue('');
  await page.getByRole('textbox', { name: '搜索会话' }).fill('First');
  await page.getByRole('tab', { name: '用量' }).click();
  const clearUsage = page.getByRole('button', { name: '清除筛选' });
  for (const width of [900, 640]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(clearUsage).toBeInViewport();
  }
  await clearUsage.click();
  await expect(page.getByRole('button', { name: '清除筛选' })).toHaveCount(0);
});

test('Grok details preserve exact token buckets and show inferred clocks and unknown calls', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  const sum = totals(1234, 8000, 76, 690, { requests: 37, usageRecords: 4, unknownRequestRecords: 1, sessions: 1 });
  await page.addInitScript(({ sum, report }) => {
    const records = [
      { id: 'grok-accuracy', toolId: 'grok', nativeId: null, title: 'Token 核对示例', cwd: null, model: 'grok-fixture', projectId: null, startedAt: 1790668800000, updatedAt: 1790672400000, favorite: true, partial: true, stale: false, messageCount: 2, usageCount: 4 },
      { id: 'grok-empty', toolId: 'grok', nativeId: null, title: '没有用量的会话', cwd: null, model: null, projectId: null, startedAt: null, updatedAt: null, favorite: false, partial: false, stale: false, messageCount: 0, usageCount: 0 },
    ];
    Object.assign(window, {
      isTauri: true, __accuracyFilters: [],
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['grok'], theme: 'system' }, tools: [{ id: 'grok', name: 'Grok' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'grok', name: 'Grok', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['grok'], preservedUnknown: [] };
        if (['list_projects', 'list_history_prices', 'refresh_history'].includes(command)) return [];
        if (command === 'list_history_sessions') return records.filter((item) => (!args.filter.search || item.title.includes(args.filter.search)) && (!args.filter.favoriteOnly || item.favorite));
        if (command === 'get_history_session') {
          const session = records.find((item) => item.id === args.id)!;
          return { session, usage: [], totals: session.id === 'grok-accuracy' ? sum : { ...sum, requests: 0, usageRecords: 0, total: 0 }, resumeReason: '原始记录没有可验证的恢复 ID', messages: session.id === 'grok-accuracy' ? [
            { id: 'q', role: 'user', text: '请核对本轮 Token 用量。', timestamp: 1790668800000, timestampSource: 'native' },
            { id: 'a', role: 'assistant', text: '已保留缓存与输出的独立计数。', timestamp: 1790672400000, timestampSource: 'turn' },
          ] : [] };
        }
        if (command === 'get_usage_report') {
          (window as typeof window & { __accuracyFilters: unknown[] }).__accuracyFilters.push(args.filter);
          return report;
        }
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, { sum, report: { ...emptyReport(), totals: sum } });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('button', { name: /Token 核对示例/ }).click();
  const usage = page.getByRole('region', { name: '会话 Token 用量' });
  await expect(usage).toHaveCount(0);
  const inferred = page.locator('time[title*="按轮次开始时间推断"]');
  await expect(inferred).toContainText('约');
  await expect(page.locator('[data-message-id="q"] time')).not.toContainText('约');
  await expect(page.getByText('已保留缓存与输出的独立计数。', { exact: true })).toBeVisible();
  if (process.env.HISTORY_ACCURACY_SCREENSHOTS) {
    await page.screenshot({ path: 'docs/verification/history-accuracy/grok-detail.png', fullPage: true });
  }
  await page.getByRole('button', { name: /没有用量的会话/ }).click();
  await expect(usage).toHaveCount(0);
  await page.getByRole('textbox', { name: '搜索会话' }).fill('Token');
  await expect(page.getByText('命中 1 / 共 2')).toBeVisible();
  await page.getByRole('group', { name: '会话筛选' }).getByRole('button', { name: '只看收藏', exact: true }).click();
  await expect(page.getByRole('group', { name: '会话筛选' }).getByRole('button', { name: '只看收藏', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('tab', { name: '用量' }).click();
  const overview = page.getByRole('region', { name: '用量概览' });
  await expect(overview).toContainText('已知模型调用');
  // The unknown-count records are counted once, in the data-boundary bar.
  await expect(page.getByRole('group', { name: '数据边界' })).toContainText('1 条记录次数未知');
  await expect(overview).not.toContainText('次数未知');
  await expect(overview).not.toContainText('每次约');
  await expect(page.getByText('筛选：搜索「Token」 · 只看收藏', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const filters = (window as typeof window & { __accuracyFilters: Array<{ search: string; favoriteOnly: boolean }> }).__accuracyFilters;
    return filters.at(-1);
  })).toMatchObject({ search: 'Token', favoriteOnly: true });
  // Search can be edited directly from Usage without losing the shared filter context.
  const usageSearch = page.getByRole('textbox', { name: '搜索会话', exact: true });
  await expect(usageSearch).toBeVisible();
  await usageSearch.fill('Token 核对');
  await expect(page.getByText('筛选：搜索「Token 核对」 · 只看收藏', { exact: true })).toBeVisible();
  await usageSearch.fill('Token');
  if (process.env.HISTORY_ACCURACY_SCREENSHOTS) {
    await page.screenshot({ path: 'docs/verification/history-accuracy/grok-usage.png', fullPage: true });
  }
  await page.getByRole('tab', { name: /^会话/ }).click();
  await page.getByRole('button', { name: '清空搜索' }).click();
  await page.getByRole('button', { name: '只看收藏', exact: true }).click();
  await expect(page.getByRole('button', { name: /没有用量的会话/ })).toBeVisible();
});

test('all-time trend averages include only dated elapsed buckets for tokens and cost', async ({ page }) => {
  const hour = 3_600_000;
  const start = Date.now() - 3 * hour;
  const report = {
    ...emptyReport(), from: start, to: start + 5 * hour, bucket: 'hour',
    // 980 tokens and $96 have no date. They belong in the overview, never in a time bucket.
    totals: totals(1000, 0, 0, 0, { requests: 3, sessions: 1, cost: 100 }),
    timeline: [
      { start, end: start + hour, totals: totals(10, 0, 0, 0, { requests: 1, cost: 1 }) },
      { start: start + hour, end: start + 2 * hour, totals: totals(10, 0, 0, 0, { requests: 1, cost: 3 }) },
      { start: start + 4 * hour, end: start + 5 * hour, totals: totals(0, 0, 0, 0) },
    ],
  };
  await page.addInitScript((report) => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['grok'], theme: 'system' }, tools: [{ id: 'grok', name: 'Grok' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'grok', name: 'Grok', history: { state: 'available', reason: '' } }], managedIds: ['grok'], preservedUnknown: [] };
        if (['list_projects', 'list_history_prices', 'refresh_history', 'list_history_sessions'].includes(command)) return [];
        if (command === 'get_usage_report') return report;
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, report);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('tab', { name: '用量' }).click();
  await page.getByRole('radio', { name: '全部', exact: true }).click();
  const overview = page.getByRole('region', { name: '用量概览' });
  await expect(overview).toContainText('1K');
  await expect(overview).toContainText('$100.00');
  const trend = page.getByRole('region', { name: /用量趋势/ });
  await expect(trend.getByText(/平均每小时/)).toHaveText(/平均每小时\s*10$/);
  await page.getByRole('radiogroup', { name: '趋势指标' }).getByRole('radio', { name: '费用', exact: true }).click();
  await expect(trend.getByText(/平均每小时/)).toHaveText(/平均每小时\s*\$2.00$/);
  await expect(overview).toContainText('$100.00');
});


test('native credits retain billing groups and unknown tokens across detail, report and filters', async ({ page }) => {
  await page.addInitScript(qoderHistoryFixtures);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('button', { name: /Qoder CN · 原生 Credits 与会话/ }).click();
  const detail = page.getByRole('tabpanel', { name: /^会话/ });
  const native = detail.getByRole('region', { name: 'CLI 自带计量' });
  await expect(native).toContainText('12.345 Credits');
  await expect(native).toContainText('原始值：24.69');
  await expect(native).toContainText('原生标记：未计费');
  await expect(native).toContainText('原生标记：可计费');
  await expect(native).toContainText('计费状态未知');
  await expect(native).toContainText('5 条记录没有 token');
  await page.locator('[data-reader-more] > summary').click();
  await page.getByText('查看恢复命令', { exact: true }).click();
  await expect(page.getByLabel('原生恢复命令')).toContainText('qoderclicn -r 11111111-2222-4333-8444-555555555555');
  await expect.poll(() => page.evaluate(() => (window as any).__qoderHistoryCalls.filter((call: any) => call.command === 'resume_history_session').length)).toBe(0);
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  const usage = page.getByRole('tabpanel', { name: '用量', exact: true });
  const summary = usage.getByRole('region', { name: '用量概览' });
  await expect(summary).not.toContainText('暂无调用次数');
  await expect(summary).toContainText('未知');
  await expect(summary).not.toContainText('$0');
  await expect(summary).not.toContainText('每次约');
  await expect(usage.getByRole('radio', { name: 'Credits', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(usage.getByRole('radio', { name: 'Token', exact: true })).toHaveCount(0);
  await expect(usage.getByRole('list', { name: '按模型用量明细' })).toContainText('13.22 Credits');
  await expect(usage.getByRole('region', { name: '消耗最多的会话' })).toContainText('13.22 Credits');
  await page.getByLabel('用量工具').click();
  await page.getByRole('option', { name: 'Qoder CN', exact: true }).click();
  await page.getByLabel('用量模型').click();
  await page.getByRole('option', { name: 'qfmodel', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__qoderHistoryCalls.filter((call: any) => call.command === 'get_usage_report').at(-1).args.filter)).toMatchObject({ toolId: 'qoder_cn', model: 'qfmodel' });
  await expect(usage.getByRole('region', { name: 'CLI 自带计量' })).toContainText('12.345 Credits');
});

test('known Qoder request with unknown credits and tokens stays visible as one call', async ({ page }) => {
  await page.addInitScript(qoderHistoryFixtures, { unknownAmounts: true });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('button', { name: /Qoder CN · 原生 Credits 与会话/ }).click();
  const detail = page.getByRole('tabpanel', { name: /^会话/ });
  await expect(detail).toContainText('1 条记录没有 token');
  await expect(detail).not.toContainText('0 Credits');
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  const usage = page.getByRole('tabpanel', { name: '用量', exact: true });
  const summary = usage.getByRole('region', { name: '用量概览' });
  await expect(summary).not.toContainText('暂无调用次数');
  await expect(summary).toContainText('1');
  await expect(summary).toContainText('未知');
  await expect(summary).not.toContainText('$0');
  await expect(summary).not.toContainText('每次约');
  await expect(usage).toContainText('1 条记录没有 token');
  await expect(usage.getByRole('radio', { name: 'Credits', exact: true })).toHaveCount(0);
  const trend = usage.getByRole('region', { name: '用量趋势 按天' });
  await expect(trend).toContainText('日志未提供已知 token');
  await expect(trend.getByRole('group')).toHaveCount(0);
});

test('session detail shows a child on the chat timeline and opens one level at a time', async ({ page }) => {
  await page.addInitScript((report) => {
    const usage = (id: string, attributions?: Array<Record<string, unknown>>) => ({ id, model: 'opus', timestamp: 1790668800000, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, inputIncludesCache: false, attributions });
    const records = [
      { id: 'linked', toolId: 'claude_code', nativeId: 'parent-native-42', title: 'Linked parent', cwd: 'C:\\project', model: 'opus', projectId: null, startedAt: 1790668803000, updatedAt: 1790668803000, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 4 },
      { id: 'absent', toolId: 'codex', nativeId: null, title: 'No association', cwd: null, model: 'gpt', projectId: null, startedAt: 1790668802000, updatedAt: 1790668802000, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 1 },
      { id: 'empty', toolId: 'claude_code', nativeId: null, title: 'No children', cwd: null, model: 'haiku', projectId: null, startedAt: 1790668801000, updatedAt: 1790668801000, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 1 },
    ];
    const details: Record<string, unknown> = {
      linked: {
        session: records[0],
        messages: [{ id: 'p1', role: 'assistant', text: 'PARENT_ONLY', timestamp: 1790668803000 }],
        usage: [
          usage('u-main', [{ kind: 'main', name: 'Planner', sessionKey: null }]),
          usage('u-child', [{ kind: 'subagent', name: null, sessionKey: 'child-review' }]),
          usage('u-deep', [{ kind: 'subagent', name: 'Deep', sessionKey: 'grand-1' }]),
          usage('u-none'),
          usage('u-unknown', [{ kind: 'unknown' }]),
        ],
        children: [
          {
            key: 'child-review', name: 'Reviewer', readable: true,
            messages: [
              { id: 'c-ask', role: 'user', text: '请核查备份对象模型、加密配置与恢复链路。', timestamp: 1790668802900 },
              { id: 'c1', role: 'assistant', text: 'CHILD_BODY', timestamp: 1790668803000 },
            ],
            children: [{ key: 'grand-1', name: 'Nested', readable: true, messages: [{ id: 'g1', role: 'assistant', text: 'GRAND_BODY', timestamp: 1790668803000 }], children: [] }],
          },
          {
            key: 'child-audit', name: 'Auditor', readable: true,
            messages: [
              { id: 'c2-ask', role: 'user', text: '请核查权限与密钥流转。', timestamp: 1790668802950 },
              { id: 'c2', role: 'assistant', text: 'AUDIT_BODY', timestamp: 1790668803000 },
            ],
            children: [],
          },
          { key: 'child-gap', name: null, readable: false, messages: [{ id: 'bad', role: 'assistant', text: 'SHOULD_NOT_APPEAR', timestamp: 1790668803000 }], children: [] },
        ],
        resumeReason: null,
      },
      absent: {
        session: records[1],
        messages: [{ id: 'a1', role: 'user', text: 'ABSENT_PARENT', timestamp: 1790668802000 }],
        usage: [usage('u-absent')],
        children: [{ key: 'hidden-child', name: 'Hidden child', readable: true, messages: [{ id: 'h1', role: 'assistant', text: 'HIDDEN_BODY', timestamp: 1790668802000 }], children: [] }],
        resumeReason: '原始记录没有可验证的恢复 ID',
      },
      empty: {
        session: records[2],
        messages: [{ id: 'e1', role: 'user', text: 'EMPTY_PARENT', timestamp: 1790668801000 }],
        usage: [usage('u-empty')],
        children: [],
        resumeReason: '原始记录没有可验证的恢复 ID',
      },
    };
    const launches: unknown[] = [];
    const reads: string[] = [];
    Object.assign(window, {
      isTauri: true, __associationLaunches: launches,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['claude_code', 'codex'], theme: 'system' }, tools: [{ id: 'claude_code', name: 'Claude Code' }, { id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [
          { id: 'claude_code', name: 'Claude Code', yoloAvailable: false, history: { state: 'available', reason: '' }, association: { state: 'available', reason: '' } },
          { id: 'codex', name: 'Codex', yoloAvailable: false, history: { state: 'available', reason: '' }, association: { state: 'unavailable', reason: '不提供主子代理关联' } },
        ], managedIds: ['claude_code', 'codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history') return [];
        if (command === 'list_history_sessions') return records;
        if (command === 'get_history_session') { reads.push(args.id); return details[args.id]; }
        if (command === 'get_usage_report') return report;
        if (command === 'copy_history_resume_command') return `claude resume '${records.find((item) => item.id === args.id)?.nativeId}'`;
        if (command === 'resume_history_session') { launches.push(args); return { toolId: 'claude_code', projectId: null, mode: args.mode, terminal: 'power_shell', status: 'terminal_requested' }; }
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
    Object.assign(window, { __associationReads: reads });
  }, emptyReport());
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  const reader = page.getByLabel('会话正文');
  await expect(reader).toContainText('PARENT_ONLY');
  await expect(reader.getByRole('article', { name: '子会话 Reviewer' })).toContainText('CHILD_BODY');
  await expect(reader).not.toContainText('GRAND_BODY');
  await expect(reader).not.toContainText('SHOULD_NOT_APPEAR');
  await expect(reader).not.toContainText('归属未知');
  await expect(reader).not.toContainText('用量归属');
  await expect(reader).not.toContainText('不提供主子代理关联');
  await expect(reader).not.toContainText('child-review');
  await expect(reader).not.toContainText('grand-1');
  await expect(reader.getByRole('button', { name: '打开 Nested' })).toHaveCount(0);
  await expect(reader.getByText('正文不可读取')).toBeVisible();
  await expect(reader.getByRole('button', { name: '打开 未命名子会话' })).toHaveCount(0);
  const cluster = reader.getByRole('region', { name: '3 个并行子会话' });
  await expect(cluster).toContainText('派发了 3 个子会话');
  const reviewCard = cluster.getByRole('article', { name: '子会话 Reviewer' });
  await expect(reviewCard.getByRole('button', { name: '展开详情' })).toHaveAttribute('aria-expanded', 'false');
  await reviewCard.getByRole('button', { name: '展开详情' }).click();
  await expect(reviewCard.getByRole('button', { name: '收起详情' })).toHaveAttribute('aria-expanded', 'true');
  await expect(reviewCard).toContainText('请核查备份对象模型、加密配置与恢复链路。');
  await reviewCard.getByRole('button', { name: '收起详情' }).click();
  await cluster.getByRole('button', { name: '收起列表' }).click();
  await expect(cluster.getByRole('article')).toHaveCount(0);
  await cluster.getByRole('button', { name: '展开 3 个' }).click();
  await expect(cluster.getByRole('article')).toHaveCount(3);
  await expect(page.getByRole('button', { name: '收藏会话' })).toBeVisible();
  await expect(page.getByRole('button', { name: '在外部终端继续' })).toBeVisible();
  await reader.getByRole('button', { name: '打开 Reviewer' }).click();
  await expect(reader).toContainText('CHILD_BODY');
  await expect(reader).not.toContainText('PARENT_ONLY');
  await expect(reader.getByRole('article', { name: '子会话 Nested' })).toContainText('GRAND_BODY');
  await expect(reader).not.toContainText('SHOULD_NOT_APPEAR');
  await expect(page.getByRole('button', { name: '收藏会话' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '在外部终端继续' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '导出 Markdown' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '导出 JSON' })).toHaveCount(0);
  await expect(page.getByRole('group', { name: '续接与命令', includeHidden: true })).toHaveCount(0);
  await expect(page.getByRole('group', { name: '导出与项目', includeHidden: true })).toHaveCount(0);
  await reader.getByRole('button', { name: '打开 Nested', exact: true }).click();
  await expect(reader).toContainText('GRAND_BODY');
  await expect(reader).not.toContainText('CHILD_BODY');
  await page.getByRole('navigation', { name: '子会话层级' }).getByRole('button', { name: 'Linked parent', exact: true }).click();
  await expect(reader).toContainText('PARENT_ONLY');
  await expect(page.getByRole('button', { name: '收藏会话' })).toBeVisible();
  await expect(page.getByRole('button', { name: '在外部终端继续' })).toBeVisible();
  await page.locator('[data-reader-more] > summary').click();
  await page.getByText('查看恢复命令', { exact: true }).click();
  await expect(page.getByLabel('原生恢复命令')).toContainText('parent-native-42');
  await expect(page.getByLabel('原生恢复命令')).not.toContainText('child-review');
  expect(await page.evaluate(() => (window as unknown as { __associationReads: string[] }).__associationReads.every((id) => id === 'linked'))).toBe(true);
  expect(await page.evaluate(() => (window as unknown as { __associationLaunches: unknown[] }).__associationLaunches)).toEqual([]);

  await page.getByRole('button', { name: /No association/ }).click();
  await expect(reader).toContainText('ABSENT_PARENT');
  await expect(reader).not.toContainText('HIDDEN_BODY');
  await expect(reader).not.toContainText('Hidden child');
  await expect(reader).not.toContainText('不提供主子代理关联');
  await expect(reader).not.toContainText('归属未知');
  await expect(page.getByRole('button', { name: /打开/ })).toHaveCount(0);

  await page.getByRole('button', { name: /No children/ }).click();
  await expect(reader).toContainText('EMPTY_PARENT');
  await expect(reader).not.toContainText('子会话');
  await expect(reader).not.toContainText('归属未知');
  await expect(reader.getByRole('button', { name: /打开/ })).toHaveCount(0);
});

test('resuming into the workbench opens that session and an external resume does not', async ({ page }) => {
  await page.addInitScript(() => {
    const session = { id: 'record-a', toolId: 'codex', nativeId: '1111', title: 'Review change', cwd: 'C:\\project', model: 'gpt', projectId: null, startedAt: 1, updatedAt: 1, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 };
    const live: Array<Record<string, unknown>> = [];
    const control = { external: false, fail: false };
    Object.assign(window, {
      isTauri: true, __resumeMode: control,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: 'desktop', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_projects') return [];
          if (command === 'refresh_history') return [];
          if (command === 'list_history_prices') return [];
          if (command === 'list_history_sessions') return [session];
          if (command === 'get_history_session') return { session, messages: [{ id: 'm1', role: 'user', text: 'Review change', timestamp: 1 }], usage: [], resumeReason: null };
          if (command === 'copy_history_resume_command') return 'codex resume 1111';
          if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'resume_history_session') {
            if (control.fail) throw new Error('无法恢复');
            if (control.external) return { toolId: 'codex', projectId: null, mode: args.mode, terminal: 'power_shell', status: 'terminal_requested', sessionId: null };
            const id = 'live-1';
            if (!live.length) live.push({ id, toolId: 'codex', projectId: null, directory: 'C:/project', mode: args.mode, running: true, exitCode: null });
            return { toolId: 'codex', projectId: null, mode: args.mode, terminal: 'workbench', status: 'session_started', sessionId: id };
          }
          if (command === 'list_workbench_sessions') return live.map((item) => ({ ...item }));
          if (command === 'replay_workbench_session') return btoa('resumed');
          if (command === 'resize_workbench_session') return null;
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await page.getByRole('button', { name: '在外部终端继续' }).click();
  await expect(page.getByRole('heading', { name: '工作台', level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText('Codex');
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText('project');
  await expect(page.getByText('已请求外部终端恢复会话')).toHaveCount(0);
  // The expanded workbench sidebar has room for every page icon.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await page.evaluate(() => { (window as unknown as { __resumeMode: { external: boolean } }).__resumeMode.external = true; });
  await page.getByRole('button', { name: '在外部终端继续' }).click();
  await expect(page.getByRole('heading', { name: '记录', level: 1 })).toBeVisible();
  await expect(page.getByText('已请求外部终端恢复会话。')).toBeVisible();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('tab', { name: /Codex/ })).toHaveCount(1);
  // The expanded workbench sidebar has room for every page icon.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await page.evaluate(() => { (window as unknown as { __resumeMode: { fail: boolean; external: boolean } }).__resumeMode.fail = true; (window as unknown as { __resumeMode: { external: boolean } }).__resumeMode.external = false; });
  await page.getByRole('button', { name: '在外部终端继续' }).click();
  await expect(page.getByRole('heading', { name: '记录', level: 1 })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('无法恢复');
  await expect(page.getByRole('heading', { name: '工作台', level: 1 })).toHaveCount(0);
});

test('CLI-reported units stay quiet when the scope also has tokens', async ({ page }) => {
  await page.addInitScript(() => {
    const now = Date.now();
    const start = new Date().setHours(0, 0, 0, 0);
    const tools = [{ id: 'codex', name: 'Codex' }, { id: 'kiro', name: 'Kiro' }].map((tool) => ({ ...tool, history: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, interfaceFormats: [], management: {} }));
    const units = [
      { unit: 'context-usage-percent', value: 9.25, originalValue: null, billable: null, records: 80, unknownOriginalRecords: 80 },
      { unit: 'credit', value: 3.14159265358, originalValue: null, billable: null, records: 5, unknownOriginalRecords: 5 },
    ];
    const base = { requests: 0, usageRecords: 0, unknownRequestRecords: 0, unknownTokenRecords: 0, sessions: 1, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: null, unpricedTokens: 0, nativeUsage: [] };
    const codex = { ...base, requests: 10, usageRecords: 10, input: 4000, output: 1000, total: 5000, cost: 1.5 };
    const kiro = { ...base, usageRecords: 85, unknownTokenRecords: 85, unknownRequestRecords: 85, nativeUsage: units };
    const all = { ...codex, sessions: 2, usageRecords: 95, unknownTokenRecords: 85, unknownRequestRecords: 85, nativeUsage: units };
    const row = (key: string, label: string, toolId: string, sum: typeof all, model: string | null) => ({ key, label, toolId, model, projectId: null, priced: sum.cost !== null, totals: sum });
    Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex', 'kiro'], theme: 'light' }, tools };
      if (command === 'list_cli_adapters') return { registered: tools, managedIds: ['codex', 'kiro'], preservedUnknown: [] };
      if (['list_projects', 'list_history_prices', 'list_history_scans', 'refresh_history', 'list_history_sessions'].includes(command)) return [];
      if (command === 'get_usage_report') return { generatedAt: now, from: args.filter?.fromMs ?? start, to: args.filter?.toMs ?? now + 1, bucket: 'day', currency: 'USD', totals: all, previous: null,
        timeline: [{ start, end: start + 86400000, totals: all }],
        byModel: [row('codex|gpt', 'gpt-6', 'codex', codex, 'gpt-6'), row('kiro|unknown', '模型未知', 'kiro', kiro, null)],
        byTool: [row('codex', 'Codex', 'codex', codex, null), row('kiro', 'Kiro', 'kiro', kiro, null)], byProject: [],
        topSessions: [], models: ['gpt-6'], untimedRequests: 0, duplicateRequests: 0, partialSessions: 0, staleSessions: 0, mixedCurrency: false, latestEventAt: now - 1000, priceSources: [], scans: [] };
      if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command.startsWith('plugin:event|')) return 1;
      return null;
    } } });
  });
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  const usage = page.getByRole('tabpanel', { name: '用量', exact: true });

  // One collapsed line instead of a card; the unit names and values open on demand.
  const native = usage.getByRole('region', { name: 'CLI 自带计量' });
  await expect(native).toContainText('85 条记录没有 token');
  const values = native.getByText('3.14159265358', { exact: true });
  await expect(values).toBeHidden();
  await native.getByText('查看 2 项', { exact: true }).click();
  await expect(values).toBeVisible();
  expect((await native.boundingBox())!.height).toBeLessThan(220);

  // The chart offers only Token and cost; the units are not metric tabs.
  await expect(usage.getByRole('radio', { name: 'Token', exact: true })).toBeVisible();
  await expect(usage.getByRole('radio', { name: /Context-usage-percent|Credit/ })).toHaveCount(0);

  // The no-token row reads as a short count, with the full values in its tooltip.
  const ranking = usage.getByRole('list', { name: '按模型用量明细' });
  const kiroRow = ranking.getByRole('listitem').filter({ hasText: '模型未知' });
  await expect(kiroRow).toContainText('2 项计量');
  await expect(kiroRow).toContainText('无 token');
  await expect(kiroRow).not.toContainText('Context-usage-percent');
  await expect(kiroRow.locator('[title*="Context-usage-percent"]')).toHaveCount(1);
  await expect(ranking.getByRole('listitem').filter({ hasText: 'gpt-6' })).toContainText('5K');
});

test('hidden records release message DOM, ignore late detail reads and restore the selection', async ({ page }) => {
  await page.addInitScript(() => {
    const session = { id: 'saved', toolId: 'codex', nativeId: null, title: 'Preserved selection', cwd: null, model: null, projectId: null, startedAt: 1, updatedAt: 1, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 };
    const probe = { reads: 0, hold: false, release: () => {} };
    Object.assign(window, { recordMemoryProbe: probe, isTauri: true, __TAURI_INTERNALS__: { invoke: async (command: string) => {
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
      if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
      if (command === 'list_history_sessions') return [session];
      if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
      if (command === 'get_history_session') {
        probe.reads++;
        if (probe.hold) await new Promise<void>(resolve => { probe.release = resolve; });
        return { session, messages: [{ id: 'm', role: 'user', text: 'RELEASE_THIS_TRANSCRIPT', timestamp: 1 }], usage: [], resumeReason: null };
      }
      if (command === 'copy_history_resume_command') return 'codex resume saved';
      if (command === 'list_projects' || command === 'list_history_prices') return [];
      if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
      if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
      return null;
    } } });
  });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '记录' }).click();
  await expect(page.getByText('RELEASE_THIS_TRANSCRIPT')).toBeVisible();
  await page.locator('[data-reader-more] > summary').click();
  await page.getByRole('combobox', { name: '恢复模式' }).selectOption('yolo');
  await nav.getByRole('button', { name: '首页' }).click();
  await expect(page.getByText('RELEASE_THIS_TRANSCRIPT')).toHaveCount(0);
  await expect(page.locator('[data-session-id="saved"]')).toHaveCount(0);
  await page.evaluate(() => { (window as any).recordMemoryProbe.hold = true; });
  await nav.getByRole('button', { name: '记录' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).recordMemoryProbe.reads)).toBe(2);
  await nav.getByRole('button', { name: '首页' }).click();
  await page.evaluate(() => { (window as any).recordMemoryProbe.release(); (window as any).recordMemoryProbe.hold = false; });
  await expect(page.getByText('RELEASE_THIS_TRANSCRIPT')).toHaveCount(0);
  await nav.getByRole('button', { name: '记录' }).click();
  await expect(page.getByText('RELEASE_THIS_TRANSCRIPT')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).recordMemoryProbe.reads)).toBe(3);
  await page.locator('[data-reader-more] > summary').click();
  await expect(page.getByRole('combobox', { name: '恢复模式' })).toHaveValue('yolo');
});

test('the resume mode starts from the CLI default mode', async ({ page }) => {
  await page.addInitScript(() => {
    const session = { id: 'saved', toolId: 'codex', nativeId: null, title: 'Default mode', cwd: null, model: null, projectId: null, startedAt: 1, updatedAt: 1, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 };
    Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: { invoke: async (command: string) => {
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
      if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [], cliMode: 'yolo', projectMode: 'normal' };
      if (command === 'list_history_sessions') return [session];
      if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
      if (command === 'get_history_session') return { session, messages: [{ id: 'm', role: 'user', text: 'DEFAULT_MODE_TRANSCRIPT', timestamp: 1 }], usage: [], resumeReason: null };
      if (command === 'copy_history_resume_command') return 'codex resume saved';
      if (command === 'list_projects' || command === 'list_history_prices') return [];
      if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
      if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
      return null;
    } } });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await expect(page.getByText('DEFAULT_MODE_TRANSCRIPT')).toBeVisible();
  await page.locator('[data-reader-more] > summary').click();
  await expect(page.getByRole('combobox', { name: '恢复模式' })).toHaveValue('yolo');
});

type ReadingMock = { failDetail: boolean; reads: number; sessions: Array<Record<string, unknown>>; messages: Record<string, Array<Record<string, unknown>>> };
/** Two local sessions; `long` is a conversation tall enough to scroll and find in. */
async function installReading(page: import('@playwright/test').Page) {
  await page.addInitScript((report) => {
    const filler = '这一段用于撑开阅读区域，确保可以滚动到会话中部。'.repeat(14);
    const long = Array.from({ length: 40 }, (_, index) => ({
      id: `m${index}`, role: index % 2 ? 'assistant' : 'user', timestamp: 1790668800000 + index * 1000,
      text: `第 ${index} 条消息${index % 10 === 5 ? ' MARK' : ''}\n\n${filler}`,
    }));
    const base = { toolId: 'codex', nativeId: null, cwd: 'C:\\demo', model: 'gpt-6-astra', projectId: null, startedAt: 1790668800000, favorite: false, partial: false, stale: false, usageCount: 0 };
    const control = {
      failDetail: false, reads: 0,
      sessions: [
        { ...base, id: 'long', title: 'Long conversation', updatedAt: 1790668900000, messageCount: long.length },
        { ...base, id: 'other', title: 'Other conversation', updatedAt: 1790668800000, messageCount: 1 },
      ],
      messages: { long, other: [{ id: 'o1', role: 'user', text: 'OTHER_BODY', timestamp: 1790668800000 }] } as Record<string, unknown[]>,
    };
    Object.assign(window, { isTauri: true, __reading: control, __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
      if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: false, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
      if (command === 'list_history_sessions') return structuredClone(control.sessions);
      if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
      if (command === 'refresh_history') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
      if (command === 'get_history_session') {
        control.reads++;
        if (control.failDetail) throw new Error('读取暂时失败');
        const session = control.sessions.find((item) => item.id === args.id);
        if (!session) throw new Error('会话不存在');
        return structuredClone({ session, messages: control.messages[args.id] ?? [], usage: [], resumeReason: null });
      }
      if (command === 'copy_history_resume_command') return `codex resume ${args.id}`;
      if (command === 'get_usage_report') return report;
      if (command === 'list_projects' || command === 'list_history_prices') return [];
      if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
      return null;
    } } });
  }, emptyReport());
}
const readingMock = (page: import('@playwright/test').Page, change: (mock: ReadingMock) => void) =>
  page.evaluate(`(${change.toString()})(window.__reading)`);
/** Top of a message relative to the reader's scroll box, or null when it is not laid out. */
const messageTop = (page: import('@playwright/test').Page, id: string) => page.evaluate((messageId) => {
  const box = document.querySelector('[aria-label="会话正文"]')?.parentElement;
  const message = document.querySelector(`[data-message-id="${messageId}"]`);
  if (!box || !message) return null;
  return Math.round(message.getBoundingClientRect().top - box.getBoundingClientRect().top);
}, id);
const readerScroll = (page: import('@playwright/test').Page) => page.evaluate(() => {
  const box = document.querySelector('[aria-label="会话正文"]')?.parentElement;
  return box ? { top: Math.round(box.scrollTop), max: Math.round(box.scrollHeight - box.clientHeight) } : null;
});

test('an open session whose refresh fails keeps its transcript, says it is stale and retries in place', async ({ page }) => {
  await installReading(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  const reader = page.getByLabel('会话正文');
  await expect(reader).toContainText('第 0 条消息');
  await readingMock(page, (mock) => { mock.failDetail = true; });
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  const stale = reader.getByRole('alert').filter({ hasText: '会话刷新失败，下面仍是上次读取的内容。' });
  await expect(stale).toBeVisible();
  // The last read stays readable instead of being replaced by an error page.
  await expect(reader).toContainText('第 0 条消息');
  await expect(page.getByRole('heading', { name: '暂时无法打开会话' })).toHaveCount(0);
  // The banner sits in the sticky reader toolbar, so it stays in view deep in the conversation.
  await page.evaluate(() => { const box = document.querySelector('[aria-label="会话正文"]')!.parentElement!; box.scrollTop = box.scrollHeight; });
  await expect(stale).toBeInViewport();
  await readingMock(page, (mock) => { mock.failDetail = false; });
  const reads = await page.evaluate(() => (window as any).__reading.reads);
  await reader.getByRole('button', { name: '重新加载会话' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__reading.reads)).toBe(reads + 1);
  await expect(stale).toHaveCount(0);
  await expect(reader).toContainText('第 39 条消息');
  await expect(reader.getByRole('button', { name: '查找本会话' })).toBeFocused();
});

test('returning to a conversation restores find, reading options, match and place, per session', async ({ page }) => {
  await installReading(page);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '记录' }).click();
  const reader = page.getByLabel('会话正文');
  await expect(reader).toContainText('第 0 条消息');
  await reader.getByRole('button', { name: '查找本会话' }).click();
  await reader.getByRole('textbox', { name: '查找本会话' }).fill('MARK');
  await expect(reader.getByRole('status')).toHaveText('1 / 4 条');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(reader.getByRole('status')).toHaveText('3 / 4 条');
  await reader.locator('[data-reader-more] > summary').click();
  await reader.getByRole('checkbox', { name: '显示原文', exact: true }).check();
  await page.keyboard.press('Escape');
  // Read from the middle of the conversation, a little into message m20.
  await page.evaluate(() => {
    const box = document.querySelector('[aria-label="会话正文"]')!.parentElement!;
    const message = document.querySelector('[data-message-id="m20"]')!;
    box.scrollTop += message.getBoundingClientRect().top - box.getBoundingClientRect().top + 37;
  });
  // The scroll event, and with it the remembered place, comes with the next frame.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const place = await messageTop(page, 'm20');
  expect(place).toBeLessThan(0);
  const expectRestored = async () => {
    await expect(reader.getByRole('textbox', { name: '查找本会话' })).toHaveValue('MARK');
    await expect(reader.getByRole('status')).toHaveText('3 / 4 条');
    await expect(reader.getByRole('checkbox', { name: '显示原文', exact: true, includeHidden: true })).toBeChecked();
    await expect.poll(async () => Math.abs((await messageTop(page, 'm20'))! - place!)).toBeLessThanOrEqual(4);
  };

  // Leaving the page releases the transcript but not where the reader was.
  await nav.getByRole('button', { name: '首页' }).click();
  await expect(page.locator('[data-message-id="m20"]')).toHaveCount(0);
  await nav.getByRole('button', { name: '记录' }).click();
  await expectRestored();
  // The find box came back without taking focus from the page.
  await expect(reader.getByRole('textbox', { name: '查找本会话' })).not.toBeFocused();

  // So does a trip to the usage tab.
  await page.getByRole('tab', { name: /用量/ }).click();
  await expect(page.locator('[data-message-id="m20"]')).toHaveCount(0);
  await page.getByRole('tab', { name: /会话/ }).click();
  await expectRestored();

  // Another conversation has its own context and starts at the top.
  await page.getByRole('button', { name: /Other conversation/ }).click();
  await expect(reader).toContainText('OTHER_BODY');
  await expect(reader.getByRole('textbox', { name: '查找本会话' })).toBeHidden();
  await expect(reader.getByRole('checkbox', { name: '显示原文', exact: true, includeHidden: true })).not.toBeChecked();
  expect((await readerScroll(page))!.top).toBe(0);
  await page.getByRole('button', { name: /Long conversation/ }).click();
  await expectRestored();

  // Content that changed while away: the saved message is gone, so the place and match are clamped.
  await nav.getByRole('button', { name: '首页' }).click();
  await readingMock(page, (mock) => { mock.messages.long = mock.messages.long.slice(0, 10); });
  await nav.getByRole('button', { name: '记录' }).click();
  await expect(reader).toContainText('第 9 条消息');
  await expect(reader.getByRole('status')).toHaveText('1 / 1 条');
  await expect.poll(async () => { const scroll = (await readerScroll(page))!; return scroll.top <= scroll.max; }).toBe(true);

  // A session that disappears from a complete list read forgets its context.
  await readingMock(page, (mock) => { mock.sessions = mock.sessions.filter((item) => item.id !== 'long'); });
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  await expect(page.getByRole('button', { name: /Long conversation/ })).toHaveCount(0);
  await readingMock(page, (mock) => { mock.sessions.unshift({ ...mock.sessions[0], id: 'long', title: 'Long conversation', messageCount: 10 }); });
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  await page.getByRole('button', { name: /Long conversation/ }).click();
  await expect(reader).toContainText('第 9 条消息');
  await expect(reader.getByRole('textbox', { name: '查找本会话' })).toBeHidden();
  await expect(reader.getByRole('checkbox', { name: '显示原文', exact: true, includeHidden: true })).not.toBeChecked();
});

test('narrow records return to the list row and keep the reading place of the opened session', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 820 });
  await installReading(page);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '记录' }).click();
  await page.getByRole('button', { name: /Long conversation/ }).click();
  const reader = page.getByLabel('会话正文');
  await expect(reader).toContainText('第 0 条消息');
  await page.evaluate(() => {
    const box = document.querySelector('[aria-label="会话正文"]')!.parentElement!;
    const message = document.querySelector('[data-message-id="m12"]')!;
    box.scrollTop += message.getBoundingClientRect().top - box.getBoundingClientRect().top + 20;
  });
  // The scroll event, and with it the remembered place, comes with the next frame.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const place = await messageTop(page, 'm12');
  await nav.getByRole('button', { name: '首页' }).click();
  await nav.getByRole('button', { name: '记录' }).click();
  await expect.poll(async () => Math.abs((await messageTop(page, 'm12'))! - place!)).toBeLessThanOrEqual(4);
  await page.getByRole('button', { name: '← 返回会话列表' }).click();
  await expect(page.locator('[data-session-id="long"]')).toBeFocused();
});

test('a failed session refresh keeps the list readable, marks the scope and retries in place', async ({ page }) => {
  await page.addInitScript((report) => {
    const control = { fail: false };
    const records = [
      { id: 'alpha', toolId: 'codex', nativeId: null, title: 'Alpha session', cwd: 'C:\alpha', model: 'gpt-6-astra', projectId: null, startedAt: 1790668802000, updatedAt: 1790668802000, favorite: false, partial: false, stale: false, messageCount: 3, usageCount: 0 },
      { id: 'beta', toolId: 'codex', nativeId: null, title: 'Beta session', cwd: 'C:\beta', model: 'gpt-6-astra', projectId: null, startedAt: 1790668801000, updatedAt: 1790668801000, favorite: false, partial: false, stale: false, messageCount: 2, usageCount: 0 },
    ];
    Object.assign(window, {
      isTauri: true, __recordFailure: control,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history') return [];
        if (command === 'list_history_sessions') {
          if (control.fail) throw new Error('列表读取失败');
          const query = String(args.filter?.search ?? '').toLowerCase();
          return records.filter((item) => !query || item.title.toLowerCase().includes(query));
        }
        if (command === 'get_history_session') return { session: records.find((item) => item.id === args.id), messages: [{ id: 'm1', role: 'user', text: '正文', timestamp: 1790668802000 }], usage: [], resumeReason: null };
        if (command === 'get_usage_report') return report;
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, emptyReport());
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await expect(page.getByRole('button', { name: /Alpha session/ })).toBeVisible();
  await page.evaluate(() => { (window as typeof window & { __recordFailure: { fail: boolean } }).__recordFailure.fail = true; });
  await page.getByRole('textbox', { name: '搜索会话' }).fill('Alpha');
  // The failed read keeps the previous rows on screen and explains the retry in place.
  await expect(page.getByText('刷新失败，下面仍是上次读取的会话。')).toBeVisible();
  await expect(page.getByRole('button', { name: /Alpha session/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Beta session/ })).toBeVisible();
  // The kept rows are counted as the last read, not against a total from before the filter.
  await expect(page.getByText('上次读取：2 个会话')).toBeVisible();
  await expect(page.getByText('命中 2 / 共 2')).toHaveCount(0);
  await page.evaluate(() => { (window as typeof window & { __recordFailure: { fail: boolean } }).__recordFailure.fail = false; });
  await page.getByRole('button', { name: '重新读取列表' }).click();
  await expect(page.getByText('刷新失败，下面仍是上次读取的会话。')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Beta session/ })).toHaveCount(0);
  // Reading keeps the filtered scope visible, stated once, with one way out of it.
  await expect(page.getByText('命中 1 / 共 2')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '清除全部筛选' })).toHaveCount(1);
  await page.getByRole('button', { name: '清除全部筛选' }).click();
  await expect(page.getByRole('textbox', { name: '搜索会话' })).toHaveValue('');
  await expect(page.getByRole('button', { name: /Beta session/ })).toBeVisible();
});

test('usage data boundaries keep unknown, partial and unpriced figures apart', async ({ page }) => {
  const sum = totals(100_000, 200_000, 0, 50_000, {
    requests: 5, usageRecords: 5, unknownRequestRecords: 2, sessions: 3,
    cost: 1, unpricedTokens: 140_000, unknownTokenRecords: 1,
  });
  const report = { ...emptyReport(), from: 1790640000000, to: 1790726400000, totals: sum,
    partialSessions: 2, staleSessions: 1, untimedRequests: 3, duplicateRequests: 4 };
  await page.addInitScript((value) => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (['list_projects', 'list_history_prices', 'refresh_history', 'list_history_sessions'].includes(command)) return [];
        if (command === 'get_usage_report') return value;
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        return null;
      } },
    });
  }, report);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  const boundaries = page.getByRole('group', { name: '数据边界' });
  await expect(boundaries).toBeVisible();
  await expect(boundaries).toContainText('的 token 没有价格');
  // Records without tokens are counted once, in the CLI-units line that explains them.
  await expect(boundaries).not.toContainText('token 未知');
  await expect(page.getByText(/1 条记录没有 token/)).toHaveCount(1);
  await expect(boundaries).toContainText('2 条记录次数未知');
  await expect(boundaries).toContainText('2 个会话记录不完整');
  await expect(boundaries).toContainText('1 个会话源暂不可读');
  await expect(boundaries).toContainText('3 条记录没有时间');
  await expect(boundaries).toContainText('已合并 4 条重复记录');
  // Totals still stand on their own above the boundary line.
  await expect(page.getByRole('region', { name: '用量概览' })).toContainText('350K');
  await boundaries.getByRole('button', { name: /没有价格/ }).click();
  await expect(page.getByRole('dialog', { name: '设置估算价格' })).toBeVisible();
});

test('the resume button names the terminal chosen in settings', async ({ page }) => {
  await page.addInitScript(() => {
    const session = { id: 'record-a', toolId: 'codex', nativeId: '1111', title: 'Review change', cwd: 'C:\project', model: 'gpt', projectId: null, startedAt: 1, updatedAt: 1, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 };
    const control = { terminal: 'workbench', launchForm: 'terminal' };
    Object.assign(window, {
      isTauri: true, __resumeLabel: control,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: control.launchForm, yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_projects') return [];
          if (command === 'refresh_history') return [];
          if (command === 'list_history_prices') return [];
          if (command === 'list_history_sessions') return [session];
          if (command === 'get_history_session') return { session, messages: [{ id: 'm1', role: 'user', text: 'Review change', timestamp: 1 }], usage: [], resumeReason: null };
          if (command === 'copy_history_resume_command') return 'codex resume 1111';
          if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
          if (command === 'get_launch_settings') return { selected: control.terminal, terminals: [{ id: 'workbench', label: '工作台', available: true }, { id: 'power_shell', label: 'PowerShell', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '记录', exact: true }).click();
  await expect(page.getByRole('button', { name: '在工作台继续' })).toBeVisible();
  await expect(page.getByRole('button', { name: '在外部终端继续' })).toHaveCount(0);
  // A later change to an external terminal is picked up when the page is shown again.
  await page.evaluate(() => { (window as unknown as { __resumeLabel: { terminal: string } }).__resumeLabel.terminal = 'power_shell'; });
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await nav.getByRole('button', { name: '记录', exact: true }).click();
  await expect(page.getByRole('button', { name: '在外部终端继续' })).toBeVisible();
  await expect(page.getByRole('button', { name: '在工作台继续' })).toHaveCount(0);
});

test('with conversations preferred, a session the ACP entry can load continues as a conversation; the terminal stays one choice away', async ({ page }) => {
  await page.addInitScript(() => {
    const session = { id: 'record-a', toolId: 'codex', nativeId: 'thread-1111', title: 'Review change', cwd: 'C:/project', model: 'gpt', projectId: null, startedAt: 1, updatedAt: 1, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 };
    const calls: { command: string; args: unknown }[] = [];
    const acp = { state: 'supported', evidence: 'interactive', reason: '', entry: { executable: 'codex-acp', args: [], origin: 'adapter', environment: { inherit: true }, versionRangeReason: '', capabilities: { session: true, authorization: true, cancel: true, resume: true }, rejectsSystemProgram: false, yolo: { kind: 'client' } } };
    Object.assign(window, {
      isTauri: true, __acpResume: calls,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'launch_cli' || command === 'resume_history_session') { calls.push({ command, args }); return { toolId: 'codex', projectId: null, mode: 'normal', terminal: 'power_shell', status: 'terminal_requested' }; }
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: 'terminal', yoloAvailable: true, acp, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_projects') return [];
          if (command === 'refresh_history') return [];
          if (command === 'list_history_prices') return [];
          if (command === 'list_history_sessions') return [session];
          if (command === 'get_history_session') return { session, messages: [{ id: 'm1', role: 'user', text: 'Review change', timestamp: 1 }], usage: [], resumeReason: null };
          if (command === 'copy_history_resume_command') return 'codex resume thread-1111';
          if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
          if (command === 'get_launch_settings') return { selected: 'power_shell', terminals: [{ id: 'power_shell', label: 'PowerShell', available: true }], cliMode: 'normal', projectMode: 'normal', interaction: 'acp' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  // The external terminal setting does not matter: a conversation always opens in the workbench.
  const resume = page.getByRole('button', { name: '以 ACP 对话继续' });
  await expect(resume).toBeVisible();
  await resume.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpResume.map((call: any) => call.command))).toEqual(['launch_cli']);
  const request = (await page.evaluate(() => (window as any).__acpResume[0].args.request)) as Record<string, unknown>;
  expect(request).toMatchObject({ toolId: 'codex', interaction: 'acp', resumeNativeId: 'thread-1111', directory: 'C:/project', sessionId: null, worktreeIntent: 'given', mode: 'normal' });

  // The terminal resume is still there, in the session options.
  await page.locator('[data-reader-more] > summary').click();
  await page.getByRole('button', { name: '改用终端继续' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpResume.map((call: any) => call.command))).toEqual(['launch_cli', 'resume_history_session']);
});

test('an OMP session keeps its native --resume command and shows only local usage', async ({ page }) => {
  const nativeId = '0190f4a2-0000-7000-8000-000000000001';
  await page.addInitScript(({ id }) => {
    const usage = { id: 'usage-1', requestCount: 1, attributions: [], model: 'fixture/fixture-model', timestamp: 1794700816828, input: 1000, output: 340, cacheRead: 200, cacheWrite: 0, inputIncludesCache: false };
    const session = { id: 'omp-record', toolId: 'omp', nativeId: id, title: 'Explain the fixture project in one sentence.', cwd: 'C:/fixture/project', model: 'fixture/fixture-model', projectId: 'project-a', startedAt: 1794700800000, updatedAt: 1794700817000, favorite: false, partial: false, stale: false, messageCount: 2, usageCount: 1 };
    const report = { generatedAt: 1794700817000, from: null, to: null, bucket: 'day', currency: 'USD', totals: { requests: 1, usageRecords: 1, unknownRequestRecords: 0, sessions: 1, input: 1000, cacheRead: 200, cacheWrite: 0, output: 340, total: 1540, nativeCostUsd: 0.0017, cost: 0.0017, unpricedTokens: 0 }, previous: null, timeline: [], byModel: [], byTool: [], byProject: [], topSessions: [], models: [], untimedRequests: 0, duplicateRequests: 0, partialSessions: 0, staleSessions: 0, mixedCurrency: false, latestEventAt: 1794700816828, priceSources: [], scans: [] };
    Object.assign(window, {
      isTauri: true, __ompResume: null,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, unknown> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['omp'], theme: 'system' }, tools: [{ id: 'omp', name: 'oh-my-pi (OMP)' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'omp', name: 'oh-my-pi (OMP)', launchForm: 'terminal', yoloAvailable: false, officialUsage: null, history: { state: 'available', reason: '' } }], managedIds: ['omp'], preservedUnknown: [] };
        if (command === 'list_projects') return [{ id: 'project-a', name: 'Fixture', path: 'C:/fixture/project', available: true, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
        if (command === 'list_history_prices' || command === 'list_history_scans' || command === 'refresh_history') return [];
        if (command === 'list_history_sessions') return [session];
        if (command === 'get_history_session') return { session, messages: [
          { id: 'm1', role: 'user', text: 'Explain the fixture project in one sentence.', timestamp: 1794700816741 },
          { id: 'm2', role: 'assistant', text: 'Fixture reply from the local test endpoint.', timestamp: 1794700816828 },
        ], usage: [usage], resumeReason: null, totals: report.totals };
        if (command === 'copy_history_resume_command') { (window as unknown as { __ompResume: unknown }).__ompResume = { args, command: `omp --resume ${id}` }; return `omp --resume ${id}`; }
        if (command === 'get_usage_report') return report;
        if (command === 'get_launch_settings') return { selected: 'power_shell', terminals: [{ id: 'power_shell', label: 'PowerShell', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, { id: nativeId });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await expect(page.getByRole('button', { name: /Explain the fixture project/ })).toBeVisible();
  await expect(page.getByLabel('会话正文')).toContainText('Fixture reply from the local test endpoint.');
  await expect(page.getByRole('button', { name: '在外部终端继续' })).toBeVisible();
  await expect(page.getByText('CLI 原生费用 · USD 0.0017', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__ompResume?.args?.id)).toBe('omp-record');
  await expect.poll(() => page.evaluate(() => (window as any).__ompResume?.command)).toBe(`omp --resume ${nativeId}`);
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  await expect(page.getByText('查看本机记录中的 Token、费用与调用次数。')).toBeVisible();
  await expect(page.getByText('CLI 原生费用 · USD 0.0017', { exact: true })).toBeVisible();
  await expect(page.getByText('无限', { exact: true })).toHaveCount(0);
  await expect(page.getByText('零余额', { exact: false })).toHaveCount(0);
  await expect(page.getByText('订阅', { exact: false })).toHaveCount(0);
});

test('failed history sources expose their native reason instead of only a failed count', async ({ page }) => {
  const detail = [
    '/home/fixture/.omp/agent/sessions/--fixture-project--/future-a.jsonl：不支持的 OMP session 版本：4',
    '/home/fixture/.omp/agent/sessions/--fixture-project--/future-b.jsonl：无法识别的 OMP 会话头',
  ].join('\n');
  await page.addInitScript((failureDetail) => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['omp'], theme: 'system' }, tools: [{ id: 'omp', name: 'oh-my-pi (OMP)' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'omp', name: 'oh-my-pi (OMP)', launchForm: 'terminal', yoloAvailable: false, history: { state: 'available', reason: '' } }], managedIds: ['omp'], preservedUnknown: [] };
        if (command === 'list_history_scans') return [{ toolId: 'omp', scannedAt: Date.now(), sourceCount: 2, failedCount: 2, incomplete: true, detail: failureDetail }];
        if (command === 'list_history_sessions') return [];
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history') return [];
        if (command === 'get_usage_report') return { generatedAt: 0, from: null, to: null, bucket: 'day', currency: 'USD', totals: { requests: 0, usageRecords: 0, unknownRequestRecords: 0, sessions: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: null, unpricedTokens: 0 }, previous: null, timeline: [], byModel: [], byTool: [], byProject: [], topSessions: [], models: [], untimedRequests: 0, duplicateRequests: 0, partialSessions: 0, staleSessions: 0, mixedCurrency: false, latestEventAt: null, priceSources: [], scans: [] };
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, detail);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  const coverage = page.locator('details').filter({ hasText: '2 个失败' });
  await coverage.locator('summary').click();
  await expect(coverage).toContainText('oh-my-pi (OMP) · 2 个来源 · 2 个失败');
  await expect(coverage).toContainText('不支持的 OMP session 版本：4');
  await expect(coverage).toContainText('无法识别的 OMP 会话头');
  await expect(coverage).toContainText('future-a.jsonl');
  await expect(coverage).toContainText('future-b.jsonl');
});

test('usage dashboard header bridges to live CLI quotas on the tools page', async ({ page }) => {
  await page.addInitScript((value) => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'], history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (['list_projects', 'list_business_workspaces', 'list_history_prices', 'refresh_history', 'list_history_sessions', 'list_usage_queries', 'list_usage_cache', 'usage_presets', 'list_accounts'].includes(command)) return [];
        if (command === 'get_usage_report') return value;
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_registered_tool_workspace') return { probe: { selectedPath: '/fixture/codex', installations: [{ path: '/fixture/codex', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '' }, profiles: [], common: null, binding: null, snapshots: [], recoveryNeeded: [], customPath: null };
        if (command.startsWith('plugin:event|')) return 1;
        return null;
      } },
    });
  }, emptyReport());
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  const quotasLink = page.getByRole('button', { name: '查看工具额度', exact: true });
  await expect(quotasLink).toBeVisible();
  await quotasLink.click();
  await expect(page.getByRole('region', { name: '工具' })).toBeVisible();
});

test('records detail header stays compact and usage KPI cards with primary charts fit above the fold at 1360px', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 850 });
  await page.addInitScript((report) => {
    const session = { id: 'compact-a', toolId: 'codex', nativeId: '1111-2222', title: 'Compact reading layout check', cwd: 'C:\\project\\cliora', model: 'gpt-6-astra', projectId: null, startedAt: 1790668800000, updatedAt: 1790668800000, favorite: false, partial: false, stale: false, messageCount: 2, usageCount: 1 };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history') return [];
        if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
        if (command === 'list_history_sessions') return [session];
        if (command === 'get_history_session') return {
          session,
          messages: [
            { id: 'm1', role: 'user', text: 'Check above-the-fold reading height.', timestamp: 1790668800000 },
            { id: 'm2', role: 'assistant', text: 'Transcript starts higher when the header is compact.', timestamp: 1790668801000 },
          ],
          usage: [],
          resumeReason: null,
        };
        if (command === 'copy_history_resume_command') return "codex resume '1111-2222'";
        if (command === 'get_usage_report') return report;
        if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command.startsWith('plugin:event|')) return 1;
        return null;
      } },
    });
  }, todayReport());

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await expect(page.getByRole('heading', { name: 'Compact reading layout check' })).toBeVisible();
  await expect(page.locator('[class*="detailMeta"]').getByTitle('gpt-6-astra', { exact: true })).toBeVisible();

  const detailMetrics = await page.evaluate(() => {
    const detailBar = document.querySelector<HTMLElement>('[data-reader-bar]');
    const transcript = document.querySelector<HTMLElement>('[aria-label="会话正文"]');
    const recordsRegion = document.querySelector<HTMLElement>('[aria-label="记录内容"]');
    return {
      detailBarHeight: detailBar ? Math.round(detailBar.getBoundingClientRect().height) : 0,
      transcriptTop: transcript ? Math.round(transcript.getBoundingClientRect().top) : 0,
      nestedToastStacks: recordsRegion ? recordsRegion.querySelectorAll('.toast-stack').length : -1,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
  expect(detailMetrics.detailBarHeight).toBeGreaterThan(0);
  expect(detailMetrics.detailBarHeight).toBeLessThanOrEqual(90);
  expect(detailMetrics.transcriptTop).toBeLessThanOrEqual(200);
  expect(detailMetrics.nestedToastStacks).toBe(0);
  expect(detailMetrics.overflowX).toBe(false);

  await page.getByRole('tab', { name: '用量', exact: true }).click();
  const summary = page.getByRole('region', { name: '用量概览' });
  await expect(summary).toBeVisible();
  const chart = page.getByRole('group', { name: /用量趋势/ });
  await expect(chart).toBeVisible();
  const composition = page.getByRole('group', { name: 'token 构成' });
  await expect(composition).toBeVisible();

  const usageMetrics = await page.evaluate(() => {
    const summaryEl = document.querySelector<HTMLElement>('[aria-label="用量概览"]');
    const chartEl = document.querySelector<HTMLElement>('[role="group"][aria-label*="用量趋势"]');
    const compEl = document.querySelector<HTMLElement>('[role="group"][aria-label="token 构成"]');
    const boundaryEl = document.querySelector<HTMLElement>('[role="group"][aria-label="数据边界"]');
    return {
      viewportHeight: window.innerHeight,
      summaryBottom: summaryEl ? Math.round(summaryEl.getBoundingClientRect().bottom) : 0,
      chartTop: chartEl ? Math.round(chartEl.getBoundingClientRect().top) : 0,
      chartBottom: chartEl ? Math.round(chartEl.getBoundingClientRect().bottom) : 0,
      compTop: compEl ? Math.round(compEl.getBoundingClientRect().top) : 0,
      boundaryVisible: !!boundaryEl && boundaryEl.getBoundingClientRect().height > 0,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
  expect(usageMetrics.boundaryVisible).toBe(true);
  expect(usageMetrics.summaryBottom).toBeLessThan(usageMetrics.viewportHeight);
  expect(usageMetrics.chartTop).toBeLessThan(560);
  expect(usageMetrics.chartBottom).toBeLessThanOrEqual(usageMetrics.viewportHeight);
  expect(usageMetrics.compTop).toBeLessThan(560);
  expect(usageMetrics.overflowX).toBe(false);

  await page.setViewportSize({ width: 720, height: 850 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

type ResumeFixture = { resumeReason?: string | null; resumeBlock?: string | null; session?: Record<string, unknown>; planError?: unknown; detail?: Record<string, unknown>; question?: string; projects?: unknown[]; report?: unknown };
/** Three sessions of a fictional project; the newest one carries the given resume state. */
async function installResume(page: import('@playwright/test').Page, fixture: ResumeFixture) {
  await page.addInitScript((value) => {
    const base = { toolId: 'codex', cwd: '/work/orchard/core', model: 'gpt-6-astra', projectId: null, startedAt: 1790668800000, favorite: false, partial: false, stale: false, usageCount: 0 };
    const sessions = ['Prune the orchard map', 'Label the seed trays', 'Water schedule'].map((title, index) => ({
      ...base, id: `orchard-${index}`, nativeId: `0190aaaa-0000-7000-8000-00000000000${index}`, title, updatedAt: 1790668900000 - index * 1000, messageCount: 24, ...(index ? {} : value.session),
    }));
    const filler = 'The rows are walked from north to south. '.repeat(16);
    const messages = Array.from({ length: 24 }, (_, index) => ({ id: `m${index}`, role: index % 2 ? 'assistant' : 'user', timestamp: 1790668800000 + index * 1000, text: index % 2 ? filler : value.question ?? `Question ${index / 2 + 1}` }));
    const probe = { planError: value.planError as unknown, calls: [] as string[], opened: [] as unknown[], hold: null as Promise<void> | null };
    Object.assign(window, { isTauri: true, __resume: probe, __TAURI_INTERNALS__: { transformCallback: () => 1, invoke: async (command: string, args: Record<string, any> = {}) => {
      probe.calls.push(command);
      if (command === 'get_registered_tool_workspace') probe.opened.push(args.toolId);
      if (command === 'list_projects' && value.projects) return value.projects;
      if (command === 'get_usage_report' && value.report) return value.report;
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['claude_code', 'codex'], theme: 'light' }, tools: [{ id: 'claude_code', name: 'Claude Code' }, { id: 'codex', name: 'Codex' }] };
      if (command === 'list_cli_adapters') return { registered: ['claude_code', 'codex'].map((id) => ({ id, name: id === 'codex' ? 'Codex' : 'Claude Code', launchForm: 'terminal', interfaceFormats: [], yoloAvailable: false, history: { state: 'available', reason: '' }, association: { state: 'available', reason: '' } })), managedIds: ['claude_code', 'codex'], preservedUnknown: [] };
      if (command === 'list_history_sessions') return sessions.filter((item) => !args.filter.search || item.title.toLowerCase().includes(args.filter.search.toLowerCase()));
      if (command === 'list_history_scans' || command === 'refresh_history') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
      if (command === 'get_history_session') {
        const session = sessions.find((item) => item.id === args.id)!;
        const own = session.id === 'orchard-0';
        return { session, messages, usage: [], resumeReason: own ? value.resumeReason ?? null : null, resumeBlock: own ? value.resumeBlock ?? null : null, effectiveCwd: session.cwd, ...(own ? value.detail : {}) };
      }
      if (command === 'copy_history_resume_command') { await probe.hold; if (probe.planError) throw probe.planError; return `codex resume ${args.id}`; }
      if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [], cliMode: 'normal', projectMode: 'normal' };
      if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command.startsWith('plugin:event|')) return 1;
      return command.startsWith('list_') || command.startsWith('usage_') ? [] : null;
    } } });
  }, fixture);
}
const openRecords = (page: import('@playwright/test').Page) => page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();

test('the header has two levels, states each filter once and leaves the first screen to the content', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  // The wording differs from the backend on purpose: only the stage may decide.
  await installResume(page, { planError: { message: 'orchard launcher is absent', action: 'generic advice', launch_stage: 'tool' } });
  await page.goto('/');
  await openRecords(page);
  await page.getByRole('textbox', { name: '搜索会话' }).fill('e');
  await expect(page.getByText('命中 3 / 共 3')).toBeVisible();
  await expect(page.getByText(/命中 \d+|筛选后/)).toHaveCount(1);
  await expect(page.getByRole('button', { name: '清除全部筛选' })).toHaveCount(1);
  await expect(page.getByLabel('已启用的筛选')).toHaveCount(0);
  await expect(page.locator('[data-resume-issue]')).toBeVisible();
  const layout = await page.evaluate(() => {
    const middle = (node: Element | null) => { const box = node!.getBoundingClientRect(); return (box.top + box.bottom) / 2; };
    const spread = (selectors: string[]) => { const found = selectors.map((selector) => middle(document.querySelector(selector))); return Math.max(...found) - Math.min(...found); };
    const first = ['main h1', 'main [role="tablist"]', '[aria-label="刷新本机记录"]'];
    const second = ['input[data-page-search]', '[aria-label="只看收藏"]', '[aria-controls="records-more-filters"]'];
    return {
      first: spread(first), second: spread(second),
      order: middle(document.querySelector(second[0])) - middle(document.querySelector(first[0])),
      firstMessage: document.querySelector('[data-reader-root] [data-message-id]')!.getBoundingClientRect().top,
      firstRow: document.querySelector('main [data-session-id]')!.getBoundingClientRect().top,
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  });
  // Title, tabs and refresh lead; search and what narrows the list stand in one row below them.
  expect(layout.first).toBeLessThanOrEqual(3);
  expect(layout.second).toBeLessThanOrEqual(3);
  expect(layout.order).toBeGreaterThan(20);
  // Before the redesign the conversation started at 492 and the list at 392 in this window.
  expect(layout.firstMessage).toBeLessThan(160);
  expect(layout.firstRow).toBeLessThan(150);
  expect(layout.overflow).toBe(false);
});

test('a refused tool stage leads to the page of that tool, whatever the message says', async ({ page }) => {
  await installResume(page, { planError: { message: 'orchard launcher is absent', action: 'generic advice', launch_stage: 'tool' } });
  await page.goto('/');
  await openRecords(page);
  const issue = page.locator('[data-resume-issue="tool"]');
  await expect(issue).toContainText('orchard launcher is absent');
  await expect(issue).not.toContainText('generic advice');
  await expect(page.getByRole('button', { name: '在工作台继续' })).toHaveCount(0);
  await issue.getByRole('button', { name: '前往工具页' }).click();
  await expect(page.getByRole('heading', { name: '工具', level: 1 })).toBeVisible();
  // The record's own tool is opened; the first one of the list is another tool.
  expect(await page.evaluate(async () => (await (window as any).__TAURI_INTERNALS__.invoke('list_cli_adapters')).managedIds[0])).toBe('claude_code');
  await expect.poll(() => page.evaluate(() => (window as any).__resume.opened)).not.toEqual([]);
  // The tool list checks the others for updates afterwards, so the first read and the page itself decide.
  expect(await page.evaluate(() => (window as any).__resume.opened[0])).toBe('codex');
  await expect(page.locator('[data-workspace-chrome]').getByRole('heading', { level: 2, name: 'Codex' })).toBeVisible();
  await expect(cliItem(page, 'Codex')).toHaveAttribute('aria-current', 'true');
  // Coming back after the repair plans the resume again.
  await page.evaluate(() => { (window as any).__resume.planError = null; });
  await openRecords(page);
  await expect(page.getByRole('button', { name: '在工作台继续' })).toBeEnabled();
  await expect(issue).toHaveCount(0);
});

for (const [kind, exit, fixture] of [
  ['identity', '新建会话', { resumeReason: 'no id', resumeBlock: 'missing_id', session: { nativeId: null } }],
  ['source', '刷新记录', { resumeReason: 'unreadable', resumeBlock: 'source_unreadable', session: { stale: true } }],
  ['remote', '重新检查', { planError: { message: 'host did not answer', remote: { code: 'ssh', message: 'host did not answer' } } }],
  // Wording that names the tools page does not lead there without the stage.
  ['other', '重新检查', { planError: { message: 'CLI 未确认安装，请在工具页检查安装路径' } }],
] as const) {
  test(`a session that cannot continue offers the matching way out: ${kind}`, async ({ page }) => {
    await installResume(page, fixture as ResumeFixture);
    await page.goto('/');
    await openRecords(page);
    const issue = page.locator('[data-resume-issue]');
    await expect(issue).toHaveAttribute('data-resume-issue', kind);
    await expect(issue.getByRole('button')).toHaveCount(1);
    const calls = (name: string) => page.evaluate((command) => (window as any).__resume.calls.filter((call: string) => call === command).length, name);
    const scans = await calls('refresh_history');
    await page.evaluate(() => { (window as any).__resume.planError = null; });
    await issue.getByRole('button', { name: exit }).click();
    if (kind === 'identity') await expect(page.getByRole('heading', { name: '工作台', level: 1 })).toBeVisible();
    else if (kind === 'source') await expect.poll(() => calls('refresh_history')).toBeGreaterThan(scans);
    else await expect(page.getByRole('button', { name: '在工作台继续' })).toBeEnabled();
  });
}

const LONG_ZH = '果园灌溉计划需要按照地块重新核对每一条支线的水量并把异常记录整理成清单交给值班同事逐项确认处理结果后再归档保存以便下次查询使用'.slice(0, 60);
const LONG_EN = 'OrchardIrrigationPlanWithoutAnySpaces'.repeat(8).slice(0, 300);
const LONG_ID = '0190aaaa-0000-7000-8000-'.repeat(6);
const LONG_PROJECT = [{ id: 'orchard', name: LONG_EN, path: `/work/${LONG_EN}`, available: true, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
/** Opens More when it is closed, and the question list in it. */
async function openOutline(reader: import('@playwright/test').Locator) {
  const more = reader.locator('[data-reader-more]');
  if (await more.getAttribute('open') === null) await more.locator('> summary').click();
  const list = more.getByRole('button', { name: '提问目录' });
  if (await list.getAttribute('aria-expanded') !== 'true') await list.click();
}
/** What sticks out sideways: page, list, reader column, header rows, or a header control outside its column or the window. */
const sidewaysOverflow = (page: import('@playwright/test').Page) => page.evaluate(() => {
  const found: string[] = [];
  const wide = (name: string, node: Element | null | undefined) => { if (node && node.scrollWidth > node.clientWidth + 1) found.push(`${name} +${node.scrollWidth - node.clientWidth}`); };
  wide('page', document.documentElement);
  wide('list', document.querySelector('main [aria-label="会话列表"]'));
  wide('library', document.querySelector('main [aria-label="会话列表"]')?.parentElement);
  const column = document.querySelector('[data-reader-root]')?.parentElement;
  if (!column) return ['no reader'];
  wide('detail', column);
  wide('reader area', column.parentElement);
  for (const side of document.querySelectorAll('[data-sides] > aside, [data-sides] > aside *')) if (getComputedStyle(side).overflowX !== 'visible') wide(`side ${side.tagName}`, side);
  const bar = column.querySelector('h2')!.parentElement!.parentElement!;
  const edge = column.getBoundingClientRect();
  for (const control of bar.querySelectorAll('button, summary, [data-resume-issue], [data-missing-dir-recovery]')) {
    const box = control.getBoundingClientRect();
    if (!box.width) continue;
    if (box.left < edge.left - 1 || box.right > Math.min(edge.left + column.clientWidth, innerWidth) + 1) found.push(`${control.textContent!.slice(0, 20)} ${Math.round(box.left)}-${Math.round(box.right)} of ${Math.round(edge.left)}-${Math.round(edge.right)}`);
  }
  for (const pill of document.querySelectorAll('[data-row-resume]')) { const box = pill.getBoundingClientRect(); if (box.width && box.right > pill.closest('[aria-label="会话列表"]')!.getBoundingClientRect().right) found.push('row resume'); }
  return found;
});

// The title is one cut line in either language, so each state takes one of them.
for (const [language, title, state, fixture, control] of [
  ['Chinese', LONG_ZH, 'ready', {}, '继续对话 · 在工作台继续'],
  ['unspaced English', LONG_EN, 'refused', { planError: { message: LONG_EN, launch_stage: 'tool' } }, '前往工具页'],
  ['unspaced English', LONG_EN, 'directory missing', { resumeReason: '原项目目录不存在，请先关联有效目录', resumeBlock: 'missing_directory', detail: { originalCwdMissing: true, effectiveCwd: null } }, '重建原目录并恢复'],
] as const) {
  test(`long ${language} data keeps every header control in view: ${state}`, async ({ page }) => {
    await installResume(page, { ...fixture, question: LONG_EN, projects: LONG_PROJECT, session: { title, model: LONG_EN, cwd: `/work/${LONG_EN}`, nativeId: LONG_ID, projectId: 'orchard' } } as ResumeFixture);
    await page.goto('/');
    await openRecords(page);
    const heading = page.locator('main h2').filter({ hasText: title });
    const main = page.locator('main');
    for (const width of [720, 1040, 1160, 1920]) {
      await page.setViewportSize({ width, height: 780 });
      if (!await heading.isVisible()) await page.locator('[data-session-id="orchard-0"]').click();
      for (const density of ['compact', 'standard', 'relaxed']) {
        await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
        const where = `${width} ${density}`;
        await expect(main.getByRole('button', { name: control, exact: true }), where).toBeInViewport({ ratio: 1 });
        await expect(page.getByRole('button', { name: '收藏会话', exact: true }), where).toBeInViewport({ ratio: 1 });
        await expect(page.locator('[data-reader-more] > summary'), where).toBeInViewport({ ratio: 1 });
        await expect.poll(() => sidewaysOverflow(page), where).toEqual([]);
        // One line, cut with an ellipsis, with the whole title on hover.
        const line = await heading.evaluate((node) => ({ height: node.getBoundingClientRect().height, line: Number.parseFloat(getComputedStyle(node).lineHeight), cut: node.scrollWidth > node.clientWidth, overflow: getComputedStyle(node).textOverflow, title: node.getAttribute('title') }));
        expect(line.height, where).toBeLessThanOrEqual(line.line + 1);
        expect(line, where).toMatchObject({ overflow: 'ellipsis', title });
        if (title === LONG_EN) expect(line.cut, where).toBe(true);
      }
      // The menu holds the same long values, with the questions open in it as well.
      await main.locator('[data-reader-more] > summary').click();
      const panel = main.getByRole('region', { name: '更多', exact: true });
      await expect(panel, `${width}`).toBeVisible();
      if (width < 1900) await panel.getByRole('button', { name: '提问目录' }).click();
      expect(await panel.evaluate((node) => { const box = node.getBoundingClientRect(); return node.scrollWidth <= node.clientWidth + 1 && box.left >= 0 && box.right <= innerWidth; }), `${width}`).toBe(true);
      await page.keyboard.press('Escape');
      await expect(main.locator('details[open]')).toHaveCount(0);
    }
  });
}

test('long child session names wrap the path instead of widening the reader', async ({ page }) => {
  const message = (id: string) => ({ id, role: 'assistant', text: 'Checked the rows', timestamp: 1790668801500 });
  const nested = { key: 'nested', name: LONG_EN, readable: true, messages: [message('n1')], children: [] };
  await installResume(page, { session: { title: LONG_EN }, detail: { children: [{ key: 'child', name: LONG_EN, readable: true, messages: [message('c1')], children: [nested] }] } });
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.goto('/');
  await openRecords(page);
  const trail = page.getByRole('navigation', { name: '子会话层级' });
  for (let depth = 0; depth < 2; depth++) {
    await page.locator('[data-reader-root]').getByRole('button', { name: `打开 ${LONG_EN}` }).click();
    await expect(trail).toBeVisible();
    for (const width of [1920, 1160, 800, 720]) {
      await page.setViewportSize({ width, height: 780 });
      if (!await trail.isVisible()) await page.locator('[data-session-id="orchard-0"]').click();
      await expect(trail).toBeVisible();
      await expect.poll(() => sidewaysOverflow(page), `${depth} ${width}`).toEqual([]);
    }
  }
});

test('long names stay inside the cards of the usage page', async ({ page }) => {
  const report = todayReport();
  const name = LONG_EN;
  await installResume(page, { projects: LONG_PROJECT, report: { ...report, models: [name],
    byModel: report.byModel.map((item) => ({ ...item, label: name, model: name })),
    byProject: report.byProject.map((item) => ({ ...item, label: name })),
    topSessions: [LONG_EN, LONG_ZH].map((title, index) => ({ ...report.topSessions[0], id: `long-${index}`, title, model: name })) } });
  await page.goto('/');
  await openRecords(page);
  await page.getByRole('tab', { name: '用量' }).click();
  const pane = page.getByRole('tabpanel');
  await expect(pane.getByRole('button', { name: new RegExp(LONG_ZH) })).toBeAttached();
  for (const view of ['模型', '项目']) {
    await pane.getByRole('radio', { name: view }).or(pane.getByRole('button', { name: view, exact: true })).first().click();
    for (const width of [720, 800, 1160, 1920]) {
      await page.setViewportSize({ width, height: 780 });
      for (const density of ['compact', 'standard', 'relaxed']) {
        await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
        await expect.poll(() => pane.evaluate((root) => {
          const found = [root, ...root.querySelectorAll('section, section > ol, section > ul, section li, details, header')].filter((node) => node.clientWidth && node.scrollWidth > node.clientWidth + 1).map((node) => `${node.tagName} ${node.getAttribute('aria-label') ?? node.getAttribute('aria-labelledby') ?? node.className} +${node.scrollWidth - node.clientWidth}`);
          if (document.documentElement.scrollWidth > innerWidth) found.push('page');
          return found;
        }), `${view} ${width} ${density}`).toEqual([]);
      }
    }
  }
});

test('a missing directory whose log is unreadable too states one cause and keeps its way out', async ({ page }) => {
  await installResume(page, { resumeReason: '原项目目录不存在，请先关联有效目录', resumeBlock: 'missing_directory', session: { stale: true }, detail: { originalCwdMissing: true, effectiveCwd: null } });
  await page.goto('/');
  await openRecords(page);
  const issue = page.locator('[data-resume-issue="directory"]');
  await expect(issue).toContainText('原项目目录不存在，请先关联有效目录');
  await expect(issue.getByRole('button', { name: '前往最近项目重新关联目录' })).toBeVisible();
  await expect(issue.getByRole('button', { name: '刷新记录' })).toHaveCount(0);
  // Another directory cannot be tried while the log is unreadable.
  await expect(page.getByRole('button', { name: '选择目录恢复' })).toHaveCount(0);
  await issue.getByRole('button', { name: '前往最近项目重新关联目录' }).click();
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
});

test('a directory refused by the planner can be replaced or relinked', async ({ page }) => {
  await installResume(page, { planError: { message: 'orchard folder cannot be entered', launch_stage: 'project_directory' } });
  await page.goto('/');
  await openRecords(page);
  const issue = page.locator('[data-resume-issue="directory"]');
  await expect(issue).toContainText('orchard folder cannot be entered');
  await expect(issue.getByRole('button', { name: '选择目录恢复' })).toBeVisible();
  await expect(issue.getByRole('button', { name: '前往最近项目重新关联目录' })).toBeVisible();
  // The directory may also simply be back.
  await page.evaluate(() => { (window as any).__resume.planError = null; });
  await issue.getByRole('button', { name: '重新检查' }).click();
  await expect(page.getByRole('button', { name: '在工作台继续' })).toBeEnabled();
});

for (const interaction of ['terminal', 'acp'] as const) {
  test(`a directory deleted after the record was opened offers its way out when continuing is refused (${interaction})`, async ({ page }) => {
    await installResume(page, {});
    await page.addInitScript((interaction) => {
      const app = window as any;
      const invoke = app.__TAURI_INTERNALS__.invoke;
      app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
        if (command === 'get_launch_settings') return { ...await invoke(command, args), interaction };
        if (command === 'list_cli_adapters' && interaction === 'acp') {
          const catalog = await invoke(command, args);
          return { ...catalog, registered: catalog.registered.map((item: any) => ({ ...item, acp: { state: 'supported', evidence: 'interactive', reason: '', entry: { executable: 'codex-acp', args: [], origin: 'adapter', environment: { inherit: true }, versionRangeReason: '', capabilities: { session: true, authorization: true, cancel: true, resume: true }, rejectsSystemProgram: false, yolo: { kind: 'client' } } } })) };
        }
        if ((command === 'resume_history_session' || command === 'launch_cli') && !args.directoryOverride) {
          app.__resume.planError = { message: 'orchard folder is gone', launch_stage: 'project_directory' };
          throw app.__resume.planError;
        }
        return invoke(command, args);
      };
    }, interaction);
    await page.goto('/');
    await openRecords(page);
    await expect(page.locator('[data-resume-issue]')).toHaveCount(0);
    await page.locator('[data-resume-interaction]').first().click();
    const issue = page.locator('[data-resume-issue="directory"]');
    await expect(issue).toContainText('orchard folder is gone');
    await expect(issue.getByRole('button', { name: '选择目录恢复' })).toBeVisible();
    await expect(issue.getByRole('button', { name: '前往最近项目重新关联目录' })).toBeVisible();
  });
}

for (const [outcome, next, target] of [
  ['success', null, '[data-resume-interaction]'],
  ['the same failure', { message: 'host did not answer', remote: { code: 'ssh', message: 'host did not answer' } }, '[data-resume-exit="retry"]'],
  ['another failure', { message: 'launcher is absent', launch_stage: 'tool' }, '[data-resume-exit="tool"]'],
] as const) {
  test(`checking again from the keyboard keeps the focus beside the outcome: ${outcome}`, async ({ page }) => {
    await installResume(page, { planError: { message: 'host did not answer', remote: { code: 'ssh', message: 'host did not answer' } } });
    await page.goto('/');
    await openRecords(page);
    const retry = page.getByRole('button', { name: '重新检查' });
    await retry.focus();
    await page.evaluate((value) => { const probe = (window as any).__resume; probe.planError = value; probe.hold = new Promise<void>((resolve) => { probe.release = resolve; }); }, next);
    const plans = () => page.evaluate(() => (window as any).__resume.calls.filter((call: string) => call === 'copy_history_resume_command').length);
    const before = await plans();
    await page.keyboard.press('Enter');
    await expect.poll(plans).toBe(before + 1);
    // The notice stays while the check runs, and a second press does not start another one.
    await expect(page.locator('[data-resume-issue]')).toHaveAttribute('aria-busy', 'true');
    await expect(retry).toHaveAttribute('aria-disabled', 'true');
    await expect(retry).toBeFocused();
    await page.keyboard.press('Enter');
    expect(await plans()).toBe(before + 1);
    await page.evaluate(() => (window as any).__resume.release());
    await expect(page.locator('[data-resume-issue][aria-busy]')).toHaveCount(0);
    await expect(page.locator(target)).toBeFocused();
  });
}

test('details and questions stand beside a wide reader and move into menus in a narrow one', async ({ page }) => {
  await installResume(page, {});
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/');
  await openRecords(page);
  const reader = page.getByLabel('会话正文');
  await expect(reader).toContainText('Question 1');
  const details = page.getByRole('complementary', { name: '会话信息' });
  const outline = page.getByRole('navigation', { name: '提问目录' });
  await expect(details).toContainText('/work/orchard/core');
  await expect(details.locator('[data-native-id-copy]')).toBeVisible();
  await expect(outline.getByRole('button')).toHaveCount(12);
  await expect(outline.getByRole('button').first()).toHaveAttribute('aria-current', 'location');
  // The text keeps a readable width instead of taking the added space.
  expect((await reader.locator('[data-message-id="m1"]').boundingBox())!.width).toBeLessThanOrEqual(820);
  await outline.getByRole('button', { name: 'Question 7' }).click();
  await expect(reader.locator('[data-message-id="m12"]')).toBeInViewport();
  await expect(outline.getByRole('button', { name: 'Question 7' })).toHaveAttribute('aria-current', 'location');
  // Reading on moves the mark along; the last question cannot reach the top edge and is still marked when picked.
  await page.evaluate(() => { const box = document.querySelector('[data-reader-root]')!.parentElement!; box.scrollTop = 0; });
  await expect(outline.getByRole('button', { name: 'Question 1', exact: true })).toHaveAttribute('aria-current', 'location');
  await outline.getByRole('button', { name: 'Question 12' }).click();
  await expect(outline.getByRole('button', { name: 'Question 12' })).toHaveAttribute('aria-current', 'location');

  await page.setViewportSize({ width: 1160, height: 780 });
  await expect(outline).toHaveCount(0);
  await expect(details).toHaveCount(0);
  const menu = reader.locator('[data-reader-more]');
  await openOutline(reader);
  await menu.getByRole('button', { name: 'Question 5' }).click();
  await expect(menu).not.toHaveAttribute('open');
  await expect(reader.locator('[data-message-id="m8"]')).toBeInViewport();
  const place = await messageTop(page, 'm8');
  // Looking at the details and leaving the page both return to the same place.
  await reader.locator('[data-reader-more] > summary').click();
  await expect(reader.getByRole('region', { name: '会话信息' })).toContainText('/work/orchard/core');
  await page.keyboard.press('Escape');
  expect(await messageTop(page, 'm8')).toBe(place);
  await page.setViewportSize({ width: 720, height: 780 });
  if (await page.locator('main').getByLabel('会话列表').isVisible()) await page.locator('[data-session-id="orchard-0"]').click();
  {
    await openOutline(reader);
    const box = (await reader.locator('details[open] > div').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(16);
    expect(box.x + box.width).toBeLessThanOrEqual(704);
    await page.keyboard.press('Escape');
  }
  await page.setViewportSize({ width: 1160, height: 780 });
  await expect(reader.locator('[data-message-id="m8"]')).toBeAttached();
  await reader.locator('[data-reader-more] > summary').click();
  await reader.getByRole('button', { name: '开头', exact: true }).click();
  await openOutline(reader);
  await reader.getByRole('button', { name: 'Question 5' }).click();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await openRecords(page);
  await expect.poll(async () => Math.abs((await messageTop(page, 'm8'))! - place!)).toBeLessThanOrEqual(4);
});

/** The reader's menu at a width where it holds everything. */
async function openReaderMenus(page: import('@playwright/test').Page) {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installResume(page, {});
  await page.goto('/');
  await openRecords(page);
  const reader = page.getByLabel('会话正文');
  const menu = reader.locator('[data-reader-more]');
  const open = async () => { await menu.locator('> summary').click(); await expect(menu).toHaveAttribute('open', ''); };
  const focusMain = () => page.evaluate(() => document.getElementById('main')!.focus());
  return { reader, menu, open, focusMain };
}

test('the words of a reading choice toggle it and the menu stays open', async ({ page }) => {
  const { reader, menu, open } = await openReaderMenus(page);
  await open();
  const questions = reader.getByRole('checkbox', { name: '只看提问', exact: true });
  // The reader names the filter as well once it is on.
  const words = reader.locator('label', { hasText: '只看提问' }).getByText('只看提问', { exact: true });
  await words.click();
  await expect(questions).toBeChecked();
  await expect(menu).toHaveAttribute('open', '');
  await words.click();
  await expect(questions).not.toBeChecked();
});

test('plain text and empty space in a reader menu can be pressed and selected without closing it', async ({ page }) => {
  const { reader, menu, open } = await openReaderMenus(page);
  await open();
  const facts = reader.getByRole('region', { name: '会话信息' });
  await facts.getByText('会话信息', { exact: true }).click();
  // Text takes no focus itself: the press hands it to the page around the menu.
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('main');
  await expect(menu).toHaveAttribute('open', '');
  const label = (await facts.locator('dt').first().boundingBox())!;
  await page.mouse.move(label.x + 1, label.y + label.height / 2);
  await page.mouse.down();
  await page.mouse.move(label.x + label.width - 1, label.y + label.height / 2, { steps: 4 });
  await page.mouse.up();
  expect(await page.evaluate(() => getSelection()!.toString().trim())).not.toBe('');
  await expect(menu).toHaveAttribute('open', '');
  // Escape still closes it from there and gives the focus back.
  await page.keyboard.press('Escape');
  await expect(menu).not.toHaveAttribute('open');
  await expect(menu.locator('> summary')).toBeFocused();

  await openOutline(reader);
  // The panel fills once it is open and slides 3px down into place; the click waits for both, so it lands inside its edge.
  await expect(reader.getByRole('button', { name: 'Question 5' })).toBeVisible();
  await menu.locator('> div').click({ position: { x: 3, y: 3 } });
  await expect(menu).toHaveAttribute('open', '');
  await reader.getByRole('heading', { name: 'Prune the orchard map' }).click();
  await expect(menu).not.toHaveAttribute('open');
});

test('a menu button works when the press leaves the focus on the page, as in WKWebView', async ({ page }) => {
  const { reader, menu, open, focusMain } = await openReaderMenus(page);
  await open();
  await reader.getByRole('button', { name: '导出 Markdown' }).hover();
  await page.mouse.down();
  await focusMain();
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => (window as any).__resume.calls.includes('plugin:dialog|save'))).toBe(true);
  await expect(menu).toHaveAttribute('open', '');
});

test('tabbing past the last control closes a reader menu', async ({ page }) => {
  const { reader, menu, open } = await openReaderMenus(page);
  await open();
  await menu.locator('button:visible, select:visible, summary:visible, input:visible').last().focus();
  await expect(menu).toHaveAttribute('open', '');
  await page.keyboard.press('Tab');
  await expect(menu).not.toHaveAttribute('open');
});

test('the first visit leaves the focus on the page title even while the page is still loading', freshPage('page.route'), async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/assets\/RecordsPage-[^/]*\.js$/, async (route) => { await held; await route.continue(); });
  await installResume(page, {});
  await page.goto('/');
  await openRecords(page);
  const title = page.getByRole('heading', { name: '记录', level: 1 });
  await expect(title).toBeFocused();
  await expect(page.getByRole('textbox', { name: '搜索会话' })).toHaveCount(0);
  release();
  await expect(page.getByRole('textbox', { name: '搜索会话' })).toBeVisible();
  await expect(title).toBeFocused();
});

/** One conversation with a run of replies, a notification from a subagent and a damaged one the adapter left alone. */
async function installRuns(page: import('@playwright/test').Page) {
  const minute = 60_000;
  const start = 1790668800000;
  const notice = `<subagent_notification>\n${JSON.stringify({ agent_path: '/root/orchard_review', status: { completed: '## Rows checked\n\nTwo rows **need** water.' } })}\n</subagent_notification>`;
  const filler = ' The rows are walked from north to south.'.repeat(30);
  const messages = [
    ['q1', 'user', 'Which rows are dry?', 0], ['a1', 'assistant', `Reading the map.${filler}`, 1], ['a2', 'assistant', 'Found the rows.', 4],
    ['a3', 'assistant', 'Seven minutes later.', 8], ['n1', 'user', notice, 9, 'agent_notification'], ['a4', 'assistant', 'The review is in.', 9],
    ['q2', 'user', '<subagent_notification>{"agent_path":', 10], ['a5', 'assistant', `Closing.${filler}`, 11], ['a6', 'assistant', 'Next day.', 24 * 60 + 12],
  ].map(([id, role, text, at, kind]) => ({ id, role, text, kind: kind ?? 'conversation', timestamp: start + Number(at) * minute, timestampSource: 'native' }));
  await installResume(page, { detail: { messages } });
}

test('a subagent notification is one line that opens formatted and never counts as a question', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installRuns(page);
  await page.goto('/');
  await openRecords(page);
  const reader = page.getByLabel('会话正文');
  const notice = reader.locator('[data-message-id="n1"]');
  const toggle = notice.getByRole('button', { name: /^子代理通知/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('orchard_review · 已完成');
  expect((await notice.boundingBox())!.height).toBeLessThanOrEqual(44);
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toBeFocused();
  await expect(notice.getByRole('heading', { name: 'Rows checked' })).toBeVisible();
  await expect(notice).toContainText('/root/orchard_review');
  await expect(notice).not.toContainText('agent_path');
  await expect(notice.getByRole('button', { name: '复制这条消息' })).toBeAttached();
  // Text the adapter did not recognise stays what the record says.
  await expect(reader.locator('[data-message-id="q2"]')).toContainText('<subagent_notification>{"agent_path":');
  await expect(reader.locator('[data-message-id="q2"]')).not.toHaveAttribute('data-context');

  await openOutline(reader);
  await expect(reader.locator('[data-outline-id]')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await reader.locator('[data-reader-more] > summary').click();
  await reader.getByRole('checkbox', { name: '显示原文', exact: true }).check();
  await expect(notice).toContainText('"agent_path":"/root/orchard_review"');
  await reader.getByRole('checkbox', { name: '只看提问', exact: true }).check();
  await expect(reader.locator('article')).toHaveCount(2);
  await expect(notice).toHaveCount(0);
});

test('one speaker is named once for five minutes; time and copy stay in reach of every message', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installRuns(page);
  await page.goto('/');
  await openRecords(page);
  const reader = page.getByLabel('会话正文');
  await expect(reader.locator('[data-message-id="a6"]')).toBeAttached();
  // a3 is seven minutes after the head, a4 follows a notification, a5 a question and a6 a new day.
  expect(await reader.locator('[data-continued]').evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.messageId))).toEqual(['a2']);
  const follow = reader.locator('[data-message-id="a2"]');
  const head = follow.locator('header');
  await page.mouse.move(0, 0);
  await expect.poll(() => head.evaluate((node) => getComputedStyle(node).opacity)).toBe('0');
  const height = (await follow.boundingBox())!.height;
  await follow.hover();
  await expect.poll(() => head.evaluate((node) => getComputedStyle(node).opacity)).toBe('1');
  await expect(head.locator('time')).toHaveText(/\d{2}:\d{2}/);
  expect((await follow.boundingBox())!.height).toBe(height);
  await page.mouse.move(0, 0);
  await follow.getByRole('button', { name: '复制这条消息' }).focus();
  await expect.poll(() => head.evaluate((node) => getComputedStyle(node).opacity)).toBe('1');
});

test('the title, the way to continue and the reading tools stay in view anywhere in the conversation', async ({ page }) => {
  await installResume(page, {});
  await page.goto('/');
  await openRecords(page);
  for (const [folded, widths] of [[false, [720, 1160, 1440, 1920]], [true, [1160]]] as const) {
    if (folded) await page.getByRole('button', { name: '折叠侧栏', exact: true }).click();
    for (const width of widths) {
      await page.setViewportSize({ width, height: 780 });
      await expect(page.locator('[data-reader-root] [data-message-id]').first()).toBeAttached();
      if (await page.locator('[data-session-id="orchard-0"]').isVisible()) await page.locator('[data-session-id="orchard-0"]').click();
      const where = `${width} folded=${folded}`;
      await page.evaluate(() => { const box = document.querySelector('[data-reader-root]')!.parentElement!; box.scrollTop = box.scrollHeight / 2; });
      await expect.poll(async () => (await readerScroll(page))!.top, where).toBeGreaterThan(100);
      const bar = page.locator('[data-reader-bar]');
      for (const item of [bar.getByRole('heading', { name: 'Prune the orchard map' }), bar.getByRole('button', { name: '在工作台继续' }), bar.getByRole('button', { name: '查找本会话' }),
        bar.getByRole('button', { name: '收藏会话' }), bar.locator('[data-reader-more] > summary')]) await expect(item, where).toBeInViewport({ ratio: 1 });
      await expect.poll(() => sidewaysOverflow(page), where).toEqual([]);
    }
  }
});

test('rows keep their height and their columns while the way to continue appears', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installResume(page, {});
  await page.goto('/');
  await openRecords(page);
  const row = page.locator('[data-session-id="orchard-1"]');
  const action = page.locator('[data-row-resume="orchard-1"]');
  const opacity = () => action.evaluate((node) => getComputedStyle(node).opacity);
  await page.mouse.move(0, 0);
  await expect.poll(opacity).toBe('0');
  const before = await row.boundingBox();
  await row.hover();
  await expect.poll(opacity).toBe('1');
  expect(await row.boundingBox()).toEqual(before);
  await page.mouse.move(0, 0);
  await action.focus();
  await expect.poll(opacity).toBe('1');
  // The open record has its button in the reader, so its row is as quiet as the others; the times end at one line.
  await expect(page.locator('[data-row-resume="orchard-0"]')).toHaveCSS('opacity', '0');
  // A row in use shows its button in place of the time.
  await action.blur();
  const ends = await page.locator('[data-session-id] time').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().right)));
  expect(new Set(ends).size).toBe(1);
});

// English has the longer times and counts beside a project name.
test('a long result list keeps low rows, whole project names and its first screen', freshPage('page.clock'), async ({ page }) => {
  await page.clock.setFixedTime(new Date(FEEDBACK_NOW));
  await page.addInitScript(uiMock, 'light');
  await page.addInitScript(installFeedbackOverrides, { kind: 'records', data: redesignRecords(), language: 'en', storage: { 'cliora:sidebar-collapsed': 'false', 'cliora:interface-density': 'standard' } });
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name: /^Records/ }).click();
  const rows = page.locator('[data-session-id]');
  await expect(rows.first()).toBeVisible();
  await page.locator('input[data-page-search]').fill(RECORDS_QUERY);
  await expect(page.locator('[data-session-id^="row"]')).toHaveCount(0);
  await expect(page.locator('[data-session-id="hit4"]')).toBeVisible();
  // Rows whole on the first screen in the reported windows, as before the rows got their room back.
  for (const [width, height, first] of [[1160, 780, 12], [1366, 780, 12], [1920, 1080, 18]] as const) {
    await page.setViewportSize({ width, height });
    const seen = await rows.evaluateAll((nodes) => {
      const list = nodes[0].closest<HTMLElement>('[aria-label][class]:not(button)')!.getBoundingClientRect();
      // Rows further down are not drawn, so only those on screen have a size.
      const shown = nodes.filter((node) => node.getBoundingClientRect().bottom <= list.bottom);
      const boxes = shown.map((node) => node.getBoundingClientRect());
      return {
        shown: shown.length,
        height: Math.min(...boxes.map((box) => box.height)),
        gap: Math.min(...boxes.slice(1).map((box, index) => box.top - boxes[index].bottom)),
        cut: shown.map((node) => node.querySelector<HTMLElement>('span:has(+ span time), span[title*="/"]')!).filter((node) => node.scrollWidth > node.clientWidth).map((node) => node.textContent),
      };
    });
    expect(seen.height, `${width}`).toBeGreaterThanOrEqual(44);
    expect(seen.height, `${width}`).toBeLessThanOrEqual(44);
    expect(seen.gap, `${width}`).toBeGreaterThanOrEqual(0);
    expect(seen.shown, `${width}`).toBeGreaterThanOrEqual(first);
    expect(seen.cut, `${width}`).toEqual([]);
  }
  // Its count is read out whole although a narrow column shows an icon and a number.
  await page.setViewportSize({ width: 1160, height: 780 });
  const row = page.locator('[data-session-id="hit1"]');
  await expect(row).toHaveAccessibleName(/43 messages/);
  // A longer name gets the room before the count does.
  const name = row.locator('span[title*="/"]').last();
  const room = await name.evaluate((node) => { node.textContent = 'cliora-desktop-companion-console'; return { shown: node.clientWidth, full: node.scrollWidth }; });
  expect(room.full).toBeGreaterThan(room.shown);
  expect(room.shown).toBeGreaterThanOrEqual(120);
});

test('the way to continue stays clear of a long title and centred in the row', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installResume(page, { session: { title: 'Prune the orchard map, then label every seed tray and write the water schedule for the north rows' } });
  await page.goto('/');
  await openRecords(page);
  for (const density of ['compact', 'standard', 'relaxed']) {
    // What a change in another window delivers.
    await page.evaluate((value) => {
      localStorage.setItem('cliora:interface-density', value);
      window.dispatchEvent(new StorageEvent('storage', { key: 'cliora:interface-density', newValue: value }));
    }, density);
    await expect(page.locator('html')).toHaveAttribute('data-density', density);
    await page.locator('[data-session-id="orchard-0"]').hover();
    await expect(page.locator('[data-row-resume="orchard-0"]')).toHaveCSS('opacity', '1');
    const place = await page.locator('[data-session-id="orchard-0"]').evaluate((row) => {
      const title = row.querySelector('strong')!;
      const inner = title.getBoundingClientRect().right - parseFloat(getComputedStyle(title).paddingRight);
      const box = row.getBoundingClientRect();
      const action = document.querySelector('[data-row-resume="orchard-0"]')!.getBoundingClientRect();
      return { lines: Math.round(title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight)), gap: action.left - inner, offset: Math.abs((action.top + action.bottom - box.top - box.bottom) / 2) };
    });
    expect(place.lines, density).toBe(1);
    expect(place.gap, density).toBeGreaterThanOrEqual(0);
    expect(place.offset, density).toBeLessThanOrEqual(1);
  }
});

test('a chosen tool is cleared on its own and each condition is on screen once', async ({ page }) => {
  await installResume(page, {});
  await page.goto('/');
  await openRecords(page);
  const bar = page.getByRole('group', { name: '会话筛选' });
  await page.getByRole('textbox', { name: '搜索会话' }).fill('orchard');
  await bar.getByRole('button', { name: '筛选', exact: true }).click();
  await bar.getByRole('button', { name: '筛选工具', exact: true }).click();
  await page.getByRole('option', { name: 'Codex', exact: true }).click();
  await expect(bar.getByRole('button', { name: '筛选工具', exact: true })).toContainText('Codex');
  await expect(page.getByLabel('已启用的筛选')).toHaveCount(0);
  // Closed, the panel leaves one chip per condition, and the chip clears it.
  await bar.getByRole('button', { name: /^筛选(?!工具|项目|模型)/ }).click();
  await expect(bar.getByRole('button', { name: '筛选工具', exact: true })).toBeHidden();
  await page.getByLabel('已启用的筛选').getByRole('button', { name: /Codex/ }).click();
  await expect(page.getByLabel('已启用的筛选')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '搜索会话' })).toHaveValue('orchard');
  await page.getByRole('button', { name: '清除全部筛选' }).click();
  await expect(page.getByRole('textbox', { name: '搜索会话' })).toHaveValue('');
});

test('without hover the continue button of a one-line title stays off the date and keeps its size', freshPage('a touch context'), async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 1160, height: 780 }, locale: 'zh-CN' });
  try {
    const page = await context.newPage();
    await installResume(page, {});
    await page.goto('/');
    await openRecords(page);
    expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true);
    const button = page.locator('[data-row-resume="orchard-1"]');
    await expect(button).toHaveCSS('opacity', '1');
    for (const density of ['compact', 'standard', 'relaxed']) {
      await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
      const layout = await button.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const row = node.parentElement!.getBoundingClientRect();
        const date = node.parentElement!.querySelector('time')!.getBoundingClientRect();
        return { size: Math.min(box.width, box.height), gap: box.left - date.right, date: date.width, inside: box.top >= row.top && box.bottom <= row.bottom, hit: node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)) };
      });
      expect(layout, density).toMatchObject({ inside: true, hit: true });
      expect(layout.size, density).toBeGreaterThanOrEqual(28);
      expect(layout.date, density).toBeGreaterThan(20);
      expect(layout.gap, density).toBeGreaterThanOrEqual(0);
    }
  } finally { await context.close(); }
});

test('attached skill instructions are one line, open on request and open by themselves when find hits them', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  const skill = `<skill>\n<name>orchard-care</name>\n<path>/skills/orchard-care/SKILL.md</path>\n${'Water the rows.\n'.repeat(40)}SKILL_ONLY\n</skill>`;
  await installResume(page, { detail: { messages: [
    { id: 'q1', role: 'user', text: 'Which rows are dry?', timestamp: 1790668800000, kind: 'conversation' },
    { id: 's1', role: 'user', text: skill, timestamp: 1790668800000, kind: 'project_context', skillName: 'orchard-care' },
    // The adapter did not mark this one, so it stays what the user wrote.
    { id: 'q2', role: 'user', text: '<skill> is a tag I am asking about', timestamp: 1790668860000, kind: 'conversation' },
    { id: 'a1', role: 'assistant', text: 'Two rows.', timestamp: 1790668861000, kind: 'conversation' },
  ] } });
  await page.goto('/');
  await openRecords(page);
  const reader = page.getByLabel('会话正文');
  const attached = reader.locator('[data-message-id="s1"]');
  const toggle = attached.getByRole('button', { name: /^附带了技能说明/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('orchard-care');
  expect((await attached.boundingBox())!.height).toBeLessThanOrEqual(44);
  await expect(reader).not.toContainText('SKILL_ONLY');
  await expect(reader.locator('[data-message-id="q2"]')).toContainText('<skill> is a tag I am asking about');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(attached).toContainText('SKILL_ONLY');
  await page.keyboard.press('Enter');
  await expect(reader).not.toContainText('SKILL_ONLY');
  await reader.getByRole('button', { name: '查找本会话' }).click();
  await reader.getByRole('textbox', { name: '查找本会话' }).fill('SKILL_ONLY');
  await expect(attached.locator('mark')).toHaveText('SKILL_ONLY');
  await page.keyboard.press('Escape');
  await expect(reader).not.toContainText('SKILL_ONLY');
});

test('the header and the conversation are one column at every width', async ({ page }) => {
  await installResume(page, {});
  await page.goto('/');
  await openRecords(page);
  await expect(page.locator('[data-reader-root] [data-message-id="m1"]')).toBeAttached();
  for (const width of [720, 1160, 1440, 1920, 2560]) {
    await page.setViewportSize({ width, height: 900 });
    if (await page.locator('[data-session-id="orchard-0"]').isVisible()) await page.locator('[data-session-id="orchard-0"]').click();
    await expect(page.locator('[data-reader-bar]')).toBeVisible();
    await expect.poll(() => page.evaluate(() => {
      const head = document.querySelector('[data-reader-bar] h2')!.parentElement!.parentElement!.getBoundingClientRect();
      const text = document.querySelector('[data-reader-root] [data-message-id]')!.getBoundingClientRect();
      return { left: Math.abs(head.left - text.left) <= 1, right: Math.abs(head.right - text.right) <= 1, oneLine: head.height <= 60 };
    }), `${width}`).toEqual({ left: true, right: true, oneLine: true });
  }
});
