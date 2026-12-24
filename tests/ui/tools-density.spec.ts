import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

// Density contract of the tools page (R8). Synthetic IPC only: two configurations, each with a
// five-hour and a weekly quota, in the two window sizes of the original report.

type Options = {
  /** Reading age in minutes; past the freshness window the numbers are only out of date. */
  ageMinutes?: number;
  failed?: boolean;
  /** The supplier reports no reset time (its window is still "fixed" or "rolling"). */
  noReset?: boolean;
  /** Hours of history that run out before the five-hour window resets. */
  draining?: boolean;
  locale?: string;
};

async function setup(page: Page, options: Options = {}) {
  await page.addInitScript((options) => {
    if (options.locale) localStorage.setItem('cliora:language', options.locale);
    const now = Date.now();
    const measuredAt = new Date(now - (options.ageMinutes ?? 1) * 60_000).toISOString();
    const window5h = { durationSeconds: 18000, resetsAt: options.noReset ? null : new Date(now + (options.draining ? 4.9 : 2.2) * 3_600_000).toISOString(), recovery: 'rolling' };
    const window7d = { durationSeconds: 604800, resetsAt: options.noReset ? null : new Date(now + 76 * 3_600_000).toISOString(), recovery: 'fixed' };
    const metric = (id: string, label: string, used: number, window: unknown) => ({ id, label, subject: 'plan', subjectId: null, unit: { kind: 'requests' }, used, remaining: 1000 - used, total: 1000, sourcePercent: used / 10, unlimited: false, expiresAt: null, neverExpires: false, window, missingReason: null });
    const ids = ['p1', 'p2'];
    const queries = ids.map((id, index) => ({ id: `q-${id}`, version: 1, generation: 1, credentials: [], config: { schemaVersion: 1, label: index ? '备用套餐' : '主力套餐', site: 'https://quota.example', identity: { profileId: id, accountId: null, contextId: null, subject: 'plan', subjectId: null }, program: { kind: 'builtin', provider: 'glm', templateVersion: 1 }, parameters: {}, targets: [], enabled: true, refreshIntervalSeconds: 0 } }));
    const result = (index: number) => ({ schemaVersion: 1, status: 'success', metrics: [metric('hour', '5 小时额度', index ? 310 : 620, window5h), metric('week', '每周额度', index ? 120 : 480, window7d)], errors: [] });
    const execution = (index: number) => ({ kind: 'saved', queryId: queries[index].id, generation: 1, identity: queries[index].config.identity });
    const cache = ids.map((_, index) => ({ queryId: queries[index].id, generation: 1, success: { execution: execution(index), source: 'builtin:glm:1', attemptedAt: measuredAt, measuredAt, result: result(index) }, attemptedAt: measuredAt, errors: options.failed ? [{ code: 'http', message: '站点返回 503', stage: 'http', retryAfterSeconds: null, metricId: null }] : [], nextAllowedAt: 0, nextAutoAt: 0, failures: 0, authPaused: false, refreshing: false }));
    const samples = (queryId: string) => !options.draining ? [] : [3, 2, 1].map((hoursAgo) => {
      const index = queries.findIndex(query => query.id === queryId);
      const at = Math.floor(now / 1000) - hoursAgo * 3600;
      const reading = result(index);
      reading.metrics = [{ ...reading.metrics[0], used: 800 - hoursAgo * 200, remaining: 200 + hoursAgo * 200 }];
      return { queryId, measuredAt: at, snapshot: { execution: execution(index), source: 'builtin:glm:1', attemptedAt: new Date(at * 1000).toISOString(), measuredAt: new Date(at * 1000).toISOString(), result: reading } };
    });
    const profile = (id: string, index: number) => ({ id, tool: 'claude_code', name: index ? '备用网关' : '主力订阅', version: 1, revision: `r${index}`, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, authentication: { kind: 'api_key' }, connection: { providerId: 'glm', interfaceFormat: 'anthropic_messages', baseUrl: index ? 'https://backup.example.test/v1' : 'https://open.bigmodel.cn/api/anthropic', model: index ? 'glm-5.3-air' : 'glm-5.3', secretRef: null, authEnvVar: null } });
    const profiles = ids.map(profile);
    const callbacks = new Map<number, (event: unknown) => void>();
    let callbackId = 0;
    let progress: number | undefined;
    const harness = { calls: [] as string[], finish: null as null | (() => void), fail: null as null | (() => void) };
    Object.assign(window, {
      densityHarness: harness,
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: unknown) => void) => { callbacks.set(++callbackId, callback); return callbackId; },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          harness.calls.push(command);
          if (command === 'plugin:event|listen') { if (args.event === 'cliora:maintenance-progress') progress = args.handler; return 1; }
          if (command.startsWith('plugin:event|')) return 1;
          if (command === 'get_bootstrap' || command === 'set_language') return { preferences: { schema_version: 1, managed_tools: ['claude_code', 'codex'], theme: 'light', language: options.locale ?? 'zh' }, tools: [{ id: 'claude_code', name: 'Claude Code' }, { id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: ['claude_code', 'codex'].map(id => ({ id, name: id === 'codex' ? 'Codex' : 'Claude Code', interfaceFormats: ['anthropic_messages'], management: { accounts: true, mcp: true, skills: true, agents: true, plugins: true, projectPlugins: true, memoryReason: '记忆目录尚未扫描' } })), managedIds: ['claude_code', 'codex'], preservedUnknown: [] };
          if (command === 'get_registered_tool_context') return { effectiveContextId: 'ctx', nativeContextError: null };
          if (command === 'get_registered_tool_workspace') return {
            probe: { tool: args.toolId, latestVersionSupported: true, selectedPath: '/Users/demo/.local/bin/claude', installations: [{ path: '/Users/demo/.local/bin/claude', version: '2.1.300', status: 'available', source: 'native', detail: null }], nativeFiles: [{ role: 'settings', path: '/Users/demo/.claude/settings.json', format: 'json', writable: true, reason: null, sensitive: false }], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['anthropic_messages'], providerPresets: [], dependencies: [], installUrl: 'https://example.com/cli', upgradeHint: '', installCommand: null, upgradeCommand: 'claude update', nativeInstallCommand: null, npmInstallCommand: null, majorUpgrade: null },
            profiles: args.toolId === 'claude_code' ? profiles : [], common: null, snapshots: [{ role: 'settings', text: '{}', fingerprint: 'fp', error: null }], recoveryNeeded: [], customPath: null, effectiveContextId: 'ctx', appliedFileState: 'match',
            binding: args.toolId !== 'claude_code' ? null : { scopeKey: 'global', tool: 'claude_code', profileId: 'p1', profileVersion: 1, appliedProfileAvailable: true, appliedSummary: { profileVersion: 1, profileRevision: 'r0', authentication: { kind: 'api_key' }, contextId: null, providerId: 'glm', baseUrl: null, model: 'glm-5.3' }, commonVersion: null, commonRevision: null, managed: {} },
          };
          if (command === 'cli_latest_version') return '2.1.314';
          if (command === 'maintain_registered_cli') {
            if (progress) callbacks.get(progress)?.({ payload: { toolId: args.toolId, output: 'Downloading package…\nRunning postinstall…' } });
            return new Promise((resolve, reject) => { harness.finish = () => resolve({ output: 'completed', version: '2.1.314' }); harness.fail = () => reject({ message: '网络中断' }); });
          }
          if (command === 'cancel_cli_maintenance') { harness.fail?.(); return null; }
          if (command === 'list_usage_queries') return queries;
          if (command === 'list_usage_cache') return structuredClone(cache);
          if (command === 'list_usage_samples') return samples(args.queryId);
          if (command === 'account_capabilities') return [];
          if (command === 'discover_native_logins') return { toolId: args.toolId, checkedAt: 1, logins: [] };
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command.startsWith('list_') || command === 'usage_presets' || command === 'scan_native_skills') return [];
          return null;
        },
      },
    });
  }, options);
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name: options.locale === 'en' ? 'Tools' : '工具', exact: true }).click();
  await expect(page.locator('[data-profile-id="p2"] [role="progressbar"]').first()).toBeVisible();
}

/** What the first screen shows: rows and metrics count only when they are completely in view. */
const firstScreen = (page: Page) => page.evaluate(() => {
  const inside = (node: Element) => { const box = node.getBoundingClientRect(); return box.height > 0 && box.top >= 0 && box.bottom <= innerHeight; };
  const metricsOf = (row: Element) => [...row.querySelectorAll('[data-quota-metric], [class*="summaryMetric_"]')];
  const rows = [...document.querySelectorAll('[data-profile-id]')];
  return {
    firstCardTop: Math.round(rows[0].getBoundingClientRect().top),
    lastMetricBottom: Math.round(Math.max(...rows.flatMap(metricsOf).map(node => node.getBoundingClientRect().bottom))),
    configurations: rows.filter(row => inside(row.querySelector('button')!) && metricsOf(row).length > 0 && metricsOf(row).every(inside)).length,
    metrics: rows.flatMap(metricsOf).filter(inside).length,
  };
});

// Before the change, with outdated readings: 1160x780 showed 1 configuration and 2 metrics with the
// first card at 250px; 940x770 the same. The second configuration ended below the window (868 / 1029px).
for (const [width, height] of [[1160, 780], [940, 770]]) {
  test(`two dual-quota configurations fit the first screen at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await setup(page, { ageMinutes: 600, draining: true });
    await expect(page.locator('[data-quota-depletion]')).toHaveCount(2);
    const screen = await firstScreen(page);
    expect(screen).toMatchObject({ configurations: 2, metrics: 4 });
    expect(screen.firstCardTop).toBeLessThanOrEqual(140);
    expect(await page.evaluate(() => document.getElementById('main')!.scrollTop)).toBe(0);
    // One line per configuration head, and both quotas of a plan side by side.
    const row = page.locator('[data-profile-id="p1"]');
    const middle = async (text: string) => { const box = (await row.getByText(text, { exact: true }).first().boundingBox())!; return box.y + box.height / 2; };
    const name = await middle('主力订阅');
    for (const text of ['正在使用', 'glm-5.3', 'API 密钥 · open.bigmodel.cn']) expect(Math.abs(await middle(text) - name)).toBeLessThanOrEqual(4);
    const [hour, week] = await Promise.all(['hour', 'week'].map(id => row.locator(`[data-quota-metric="${id}"]`).boundingBox()));
    expect(hour!.y).toBe(week!.y);
    expect(week!.x).toBeGreaterThan(hour!.x + hour!.width);
  });
}

test('the header is two rows and folds the secondary list actions into a menu when it is tight', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 800 });
  await setup(page);
  const chrome = page.locator('[data-workspace-chrome]');
  await expect(chrome.getByRole('heading', { name: '工具', level: 1 })).toBeFocused();
  for (const width of [1360, 1160, 940, 720]) {
    await page.setViewportSize({ width, height: 800 });
    expect((await chrome.boundingBox())!.height).toBeLessThanOrEqual(90);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await expect(chrome.getByRole('button', { name: '新建配置', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(chrome.getByRole('button', { name: '配置范围' })).toBeInViewport({ ratio: 1 });
  }
  await expect(chrome.getByRole('button', { name: '通用配置', exact: true })).toBeHidden();
  const more = chrome.getByRole('button', { name: '更多配置操作' });
  await more.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: '更多配置操作' });
  await expect(menu.getByRole('menuitem', { name: '启动', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: '通用配置', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  // Every capability tab is reachable by keyboard and scrolls itself into the narrow strip.
  await page.getByRole('tab', { name: '配置', exact: true }).focus();
  await page.keyboard.press('End');
  const last = page.getByRole('tab', { name: '记忆', exact: true });
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect.poll(async () => {
    const [tab, strip] = await Promise.all([last.boundingBox(), page.getByRole('tablist', { name: '当前任务' }).boundingBox()]);
    return tab!.x >= strip!.x - 1 && tab!.x + tab!.width <= strip!.x + strip!.width + 1;
  }).toBe(true);
});

// The navigation is a sidebar from 761px on, so 780px leaves the bar less room than 720px.
const allTabsFit = { zh: [720, 760, 780, 820, 920, 1360], en: [720, 760, 900, 940, 1024, 1160, 1360] };
for (const [locale, widths] of Object.entries(allTabsFit)) test(`all seven capability tabs are completely visible without scrolling (${locale})`, async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 780 });
  await setup(page, { locale });
  const tabs = page.locator('[data-tools-taskbar]').getByRole('tablist');
  await expect(tabs.getByRole('tab')).toHaveCount(7);
  for (const width of widths) {
    await page.setViewportSize({ width, height: 780 });
    await expect.poll(() => tabs.evaluate(node => node.scrollWidth - node.clientWidth), { message: `${width}px` }).toBeLessThanOrEqual(0);
    for (const tab of await tabs.getByRole('tab').all()) await expect(tab).toBeInViewport({ ratio: 1 });
    await expect(page.locator('[data-scroll-right]')).toHaveCount(0);
  }
});

test('a bar too tight for all tabs shows that it scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 780 });
  await setup(page, { locale: 'en' });
  const strip = page.locator('[data-scroll-right]');
  await expect(strip).toHaveCount(1);
  await expect.poll(() => strip.evaluate(node => getComputedStyle(node, '::after').opacity)).toBe('1');
  expect(await strip.evaluate(node => getComputedStyle(node, '::after').content)).toContain('›');
});

test('an outdated reading is stated once, claims no failure and leaves no bare reset', async ({ page }) => {
  await setup(page, { ageMinutes: 600, noReset: true });
  const row = page.locator('[data-profile-id="p1"]');
  await expect(row.getByText(/^更新于 .+ · 已过期$/)).toHaveCount(1);
  await expect(row.getByText(/过期/)).toHaveCount(1);
  await expect(row).not.toContainText('没有更新');
  await expect(row.getByRole('alert')).toHaveCount(0);
  await expect(row).not.toContainText('重置');
  await expect(row).not.toContainText('滚动恢复');
  await row.getByText('额度详情', { exact: true }).click();
  await expect(row.getByText('5 小时窗口', { exact: true })).toBeVisible();
  await expect(row).not.toContainText('重置');
  await expect(row).not.toContainText('滚动恢复');
});

test('a failed refresh keeps its reason, and the refresh button looks the same in every state', async ({ page }) => {
  const look = () => page.locator('[data-profile-id="p1"]').getByRole('button', { name: '刷新额度' }).evaluate((node) => {
    const style = getComputedStyle(node);
    return [style.backgroundColor, style.borderColor, style.color, style.height];
  });
  await setup(page);
  const fresh = await look();
  await setup(page, { ageMinutes: 600 });
  await expect(page.getByText(/已过期/).first()).toBeVisible();
  expect(await look()).toEqual(fresh);
  await setup(page, { failed: true });
  const row = page.locator('[data-profile-id="p1"]');
  await expect(row.getByRole('alert')).toHaveText('站点返回 503');
  // The last good reading is recent, so it is not called outdated.
  await expect(row.getByText(/已过期/)).toHaveCount(0);
  expect(await look()).toEqual(fresh);
});

test('the summary warns only when a quota runs out before its reset; the trend stays in details', async ({ page }) => {
  await setup(page, { draining: true });
  const row = page.locator('[data-profile-id="p1"]');
  await expect(row.locator('[data-quota-depletion]')).toHaveText(/^预计 .+后耗尽，早于重置$/);
  await expect(row.getByRole('img', { name: /燃尽曲线/ })).toHaveCount(0);
  await row.getByText('额度详情', { exact: true }).click();
  await expect(row.getByRole('img', { name: /燃尽曲线/ })).toBeVisible();
});

test('running maintenance leaves the configurations uncovered and follows a switch of tab', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page);
  await page.getByText('安装与更新', { exact: true }).click();
  const cli = page.locator('[data-install-row="cli"]');
  await expect(cli).toContainText('2.1.300');
  await expect(cli).toContainText('2.1.314');
  expect((await cli.boundingBox())!.height).toBeLessThanOrEqual(80);
  await cli.getByRole('button', { name: '更新', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  await expect(cli.locator('[data-maintenance-inline]')).toBeVisible();
  expect(await firstScreen(page)).toMatchObject({ configurations: 2, metrics: 4 });
  const covered = await page.locator('[data-profile-id] button').evaluateAll((buttons) => buttons.filter((button) => {
    const box = button.getBoundingClientRect();
    if (!box.width) return false;
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return !top || !(button.contains(top) || top.contains(button));
  }).length);
  expect(covered).toBe(0);
  // Another capability tab closes the install panel; the same line moves into the header, still in flow.
  await page.getByRole('tab', { name: '账号', exact: true }).click();
  await expect(page.locator('[data-maintenance-inline]')).toHaveCount(1);
  await expect(page.locator('[data-workspace-chrome] [data-maintenance-inline]')).toBeVisible();
  await page.evaluate(() => (window as any).densityHarness.finish());
  await expect(page.locator('[data-maintenance-inline]')).toContainText('当前版本 2.1.314');
});

test('the English page keeps the same two rows without overflow', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 780 });
  await setup(page, { locale: 'en', ageMinutes: 600, draining: true });
  await expect(page.getByText(/^Updated at .+ · out of date$/)).toHaveCount(2);
  await expect(page.locator('[data-quota-depletion]').first()).toHaveText(/before the reset$/);
  expect((await page.locator('[data-workspace-chrome]').boundingBox())!.height).toBeLessThanOrEqual(90);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});
