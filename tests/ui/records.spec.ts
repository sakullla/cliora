import { expect, test } from './sharedPage';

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
  await navigation.getByRole('button', { name: '记录', exact: true }).click();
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
  expect(listLayout.minHeight).toBeLessThanOrEqual(60);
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
  await navigation.getByRole('button', { name: '记录', exact: true }).click();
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
  const moreMenu = page.getByRole('button', { name: '导出与更多', exact: true });
  await expect(moreMenu).toBeVisible();
  await expect(page.getByRole('button', { name: '导出 CSV', exact: true })).toHaveCount(0);
  await moreMenu.click();
  await page.getByRole('menuitem', { name: '设置估算价格', exact: true }).click();
  await expect(priceDialog.getByLabel('价格工具')).toBeVisible();
  await expect(priceDialog.getByLabel('价格模型')).toHaveValue('');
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
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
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
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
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

/** Two local sessions; `long` is a conversation tall enough to scroll and find in. */
/** Top of a message relative to the reader's scroll box, or null when it is not laid out. */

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
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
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

test('usage data boundary collapses multiple caveats into one quiet expandable line', async ({ page }) => {
  const report = { ...todayReport(), partialSessions: 2, untimedRequests: 3 };
  await page.addInitScript((data) => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'get_usage_report') return data;
        if (command === 'get_history_scan_progress') return { running: false };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command.startsWith('plugin:event|')) return 1;
        return [];
      } },
    });
  }, report);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await page.getByRole('tab', { name: '用量', exact: true }).click();
  const boundary = page.getByRole('group', { name: '数据边界' });
  await expect(boundary).toContainText('22% 的 token 没有价格');
  const toggle = boundary.getByRole('button', { name: '+2 项说明' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(boundary).not.toContainText('2 个会话记录不完整');
  await toggle.click();
  await expect(boundary).toContainText('2 个会话记录不完整');
  await expect(boundary).toContainText('3 条记录没有时间');
  await boundary.getByRole('button', { name: '收起' }).click();
  await expect(boundary).not.toContainText('2 个会话记录不完整');
});


test('usage legend, chart keyboard and peak keep a route back to the exact dates and filters', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.addInitScript(report => {
    const requests: any[] = [];
    const cli = { id: 'tools-one', name: 'Demo', history: { state: 'available', reason: '' } };
    localStorage.setItem('cliora.usage.range', '7');
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 6);
    function day(offset: number) {
      const date = new Date(start);
      date.setDate(start.getDate() + offset);
      return date.getTime();
    }
    const week = Array.from({ length: 7 }, (_, index) => {
      const input = index === 1 ? 8900 : 110;
      const output = index === 5 ? 1700 : 230;
      return { start: day(index), end: day(index + 1), totals: {
        ...report.totals, input, output, cacheRead: 8000, cacheWrite: 0, total: input + output + 8000,
      } };
    });
    Object.assign(window, {
      isTauri: true, __dates: week, __requests: requests,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: [cli.id], theme: 'light' }, tools: [cli] };
        if (command === 'list_cli_adapters') return { registered: [cli], managedIds: [cli.id], preservedUnknown: [] };
        if (command === 'get_usage_report') {
          const { fromMs, toMs } = args.filter;
          requests.push(args.filter);
          const single = toMs - fromMs < 26 * 3600000;
          return { ...report, bucket: single ? 'hour' : 'day', from: fromMs, to: toMs,
            timeline: single ? report.timeline.map(({ start, end, totals }) => ({
              start: fromMs + start - report.from, end: fromMs + end - report.from, totals,
            })) : week };
        }
        if (command === 'get_history_scan_progress') return { running: false };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command.startsWith('plugin:event|')) return 1;
        return [];
      } },
    });
  }, todayReport());
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await page.getByRole('tab', { name: '用量' }).click();
  const chart = page.locator('[data-trend-metric]');
  const summary = page.getByRole('region', { name: '用量概览' });
  const series = page.getByRole('group', { name: 'Token 趋势分类' });
  const input = page.getByRole('textbox', { name: '搜索会话' });
  const lastRequest = () => page.evaluate(() => (window as any).__requests.at(-1));
  await input.fill('demo');
  await expect.poll(lastRequest).toMatchObject({ search: 'demo' });
  await expect(chart.locator('[data-peak]')).toHaveCount(1);
  const initial = await lastRequest();
  const dates = await page.evaluate(() => (window as any).__dates);
  await series.getByRole('button', { name: '输出' }).click();
  await expect(chart).toHaveAttribute('data-token-part', 'output');
  await expect(chart.locator('[data-peak] [data-key]')).toHaveCount(1);
  await expect(page.getByRole('region', { name: '用量趋势' })).toContainText('峰值 1.7K');
  await chart.locator('[data-peak]').click();
  await expect.poll(lastRequest).toMatchObject({ fromMs: dates[5].start, toMs: dates[5].end, search: 'demo' });
  const back = page.getByRole('button', { name: '返回近 7 天' });
  await expect(back).toBeFocused();
  await expect(page.getByText('按小时', { exact: true })).toBeVisible();
  await expect(chart).toHaveAttribute('data-token-part', 'output');
  expect(await page.evaluate(() => localStorage.getItem('cliora.usage.range'))).toBe('7');
  await back.click();
  await expect.poll(lastRequest).toEqual(initial);
  await expect(page.getByRole('radio', { name: '近 7 天' })).toBeFocused();
  await series.getByRole('button', { name: '全部分类' }).click();
  await expect(chart).not.toHaveAttribute('data-token-part', /.+/);
  await summary.getByRole('button', { name: /缓存命中/ }).click();
  await expect(chart).toHaveAttribute('data-trend-metric', 'cacheRate');
  await expect(chart).toContainText('100%');
  await summary.getByRole('button', { name: /模型调用/ }).click();
  await expect(chart).toHaveAttribute('data-trend-metric', 'requests');
  await chart.press('Home');
  await chart.press('ArrowRight');
  await expect(chart.getByRole('status')).toContainText('40 次');
  await chart.press('Escape');
  await expect(chart.getByRole('status')).toBeHidden();
  await chart.press('Home');
  await chart.press('Enter');
  await expect.poll(lastRequest).toMatchObject({ fromMs: dates[0].start, toMs: dates[0].end, search: 'demo' });
  await expect(chart).toHaveAttribute('data-trend-metric', 'requests');
  await page.getByRole('radio', { name: '本月', exact: true }).click();
  await expect(back).toBeHidden();
  await expect(input).toHaveValue('demo');
});


test('prices follow tool and model, isolate drafts, validate locally and serialize a slow save', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await page.addInitScript(report => {
    const tools = ['alpha', 'beta'].map(id => ({ id, name: id.toUpperCase(), history: { state: 'available', reason: '' } }));
    const prices = tools.map(({ id }, index) => ({
      toolId: id, model: 'shared', inputPerMillion: 1 + index, outputPerMillion: 5, cacheReadPerMillion: .25,
      cacheWritePerMillion: 0, currency: 'USD', source: 'local', updatedAt: 1000,
    }));
    const saved: any[] = [];
    report.byModel = [{ ...report.byModel[0], label: 'shared', toolId: 'alpha', model: 'shared', priced: true }];
    Object.assign(window, {
      isTauri: true, __saved: saved,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: tools.map(tool => tool.id), theme: 'light' }, tools };
        if (command === 'list_cli_adapters') return { registered: tools, managedIds: tools.map(tool => tool.id), preservedUnknown: [] };
        if (command === 'get_usage_report') return report;
        if (command === 'list_history_prices') return prices;
        if (command === 'save_history_price') {
          saved.push(args.price);
          if (saved.length === 1) throw new Error('本机暂时无法写入');
          await new Promise(resolve => { (window as any).__releaseSave = resolve; });
          return args.price;
        }
        if (command === 'get_history_scan_progress') return { running: false };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command.startsWith('plugin:event|')) return 1;
        return [];
      } },
    });
  }, todayReport());
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await page.getByRole('tab', { name: '用量' }).click();
  await expect(page.locator('[data-trend-metric]')).toBeVisible();
  const openPrices = async () => {
    await page.getByRole('button', { name: '导出与更多', exact: true }).click();
    await page.getByRole('menuitem', { name: '设置估算价格', exact: true }).click();
  };
  await openPrices();
  const dialog = page.getByRole('dialog', { name: '设置估算价格' });
  const tool = dialog.getByLabel('价格工具');
  const model = dialog.getByLabel('价格模型');
  const input = dialog.getByLabel('输入单价');
  const save = dialog.getByRole('button', { name: '保存价格' });
  await tool.click();
  await page.getByRole('option', { name: 'ALPHA' }).click();
  await model.fill('shared');
  await expect(input).toHaveValue('1');
  await expect(dialog.locator('[data-price-preview]')).toContainText('$0.53');
  await input.fill('3.25');
  await tool.click();
  await page.getByRole('option', { name: 'BETA' }).click();
  await expect(input).toHaveValue('2');
  await model.fill('new');
  await expect(input).toHaveValue('');
  await model.fill('shared');
  await tool.click();
  await page.getByRole('option', { name: 'ALPHA' }).click();
  await expect(input).toHaveValue('3.25');
  await input.fill('-1');
  await save.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toBeInViewport({ ratio: .99 });
  await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: .99 });
  await expect(save).toBeInViewport({ ratio: .99 });
  expect(await page.evaluate(() => (window as any).__saved.length)).toBe(0);
  await input.fill('3.25');
  await save.click();
  await expect(dialog.getByRole('alert')).toContainText('本机暂时无法写入');
  await expect(input).toHaveValue('3.25');
  await save.click();
  await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseSave)).toBe('function');
  await expect(save).toBeDisabled();
  await page.keyboard.press('Control+s');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  const values = await page.evaluate(() => (window as any).__saved);
  expect(values).toHaveLength(2);
  expect(values[1]).toMatchObject({ toolId: 'alpha', model: 'shared', inputPerMillion: 3.25, cacheWritePerMillion: 0 });
  await page.evaluate(() => (window as any).__releaseSave());
  await expect(dialog).toBeHidden();
  await openPrices();
  await tool.click();
  await page.getByRole('option', { name: 'ALPHA' }).click();
  await model.fill('shared');
  await expect(input).toHaveValue('3.25');
});
