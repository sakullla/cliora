import { type Page } from '@playwright/test';
import { mock } from '../../scripts/capture-ui-mock.mjs';
import { cliItem } from './cli-switcher';
import { expect, test } from './sharedPage';
import { expectReadable, textProblems } from './text-fit';
import { installConfigurationProtocol } from './configuration-workspace-fixture';
import { chooseProfile } from './loadApp';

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
  density?: 'compact' | 'standard' | 'relaxed';
  /** Names of the Claude Code configurations p1, p2, …; the first two carry quotas. */
  names?: string[];
  /** Models of the same configurations, and the host all of them use. */
  models?: string[];
  host?: string;
  /** Name of the first CLI. */
  toolName?: string;
  /** The configuration in use, or 'none'. */
  used?: string;
  /** Its ACP bridge has an update as well. */
  bridge?: boolean;
  /** How long an apply and the read after it take. */
  applyMs?: number;
  holdApply?: boolean;
  applyFails?: boolean;
  /** What the first reads say about the applied file; an apply makes it match again. */
  fileState?: 'changed' | 'unknown';
  /** No configuration has a quota. */
  noQuota?: boolean;
  /** Let the test release the first quota read after the configurations are in place. */
  holdQuotas?: boolean;
  /** A third quota, and names and reset times that are long. */
  longQuotas?: boolean;
  /** The configuration editor answers. */
  editor?: boolean;
  /** The latest public version of the CLI; the installed one is 2.1.300. */
  latest?: string;
  /** The lookup of the latest version waits for `densityHarness.releaseLatest()`. */
  holdLatest?: boolean;
  /** Cliora knows no command that updates this installation. */
  noUpgrade?: boolean;
};

async function setup(page: Page, options: Options = {}) {
  await page.addInitScript((options) => {
    if (options.locale) localStorage.setItem('cliora:language', options.locale);
    if (options.density) localStorage.setItem('cliora:interface-density', options.density);
    const claudeName = options.toolName ?? 'Claude Code';
    const wait = (ms = 0) => ms ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();
    const now = Date.now();
    const measuredAt = new Date(now - (options.ageMinutes ?? 1) * 60_000).toISOString();
    const window5h = { durationSeconds: 18000, resetsAt: options.noReset ? null : new Date(now + (options.draining ? 4.9 : 2.2) * 3_600_000).toISOString(), recovery: 'rolling' };
    const window7d = { durationSeconds: 604800, resetsAt: options.noReset ? null : new Date(now + 76 * 3_600_000).toISOString(), recovery: 'fixed' };
    const metric = (id: string, label: string, used: number, window: unknown) => ({ id, label, subject: 'plan', subjectId: null, unit: { kind: 'requests' }, used, remaining: 1000 - used, total: 1000, sourcePercent: used / 10, unlimited: false, expiresAt: null, neverExpires: false, window, missingReason: null });
    const ids = ['p1', 'p2'];
    const queries = ids.map((id, index) => ({ id: `q-${id}`, version: 1, generation: 1, credentials: [], config: { schemaVersion: 1, label: index ? '备用套餐' : '主力套餐', site: 'https://quota.example', identity: { profileId: id, accountId: null, contextId: null, subject: 'plan', subjectId: null }, program: { kind: 'builtin', provider: 'glm', templateVersion: 1 }, parameters: {}, targets: [], enabled: true, refreshIntervalSeconds: 0 } }));
    const used = (window as any).usedOverride as Record<string, [number, number]> | undefined;
    const result = (index: number) => ({ schemaVersion: 1, status: 'success', metrics: [metric('hour', '5 小时额度', used?.[ids[index]][0] ?? (index ? 310 : 620), window5h), metric('week', '每周额度', used?.[ids[index]][1] ?? (index ? 120 : 480), window7d), ...(options.longQuotas ? [
      metric('long', 'Shared five-hour allowance of the whole team workspace 团队工作区共享的五小时滚动额度', index ? 1040 : 960, { ...window5h, resetsAt: new Date(now + 400.6 * 86_400_000).toISOString() }),
    ] : [])], errors: [] });
    const execution = (index: number) => ({ kind: 'saved', queryId: queries[index].id, generation: 1, identity: queries[index].config.identity });
    const cache = ids.map((_, index) => ({ queryId: queries[index].id, generation: 1, success: { execution: execution(index), source: 'builtin:glm:1', attemptedAt: measuredAt, measuredAt, result: result(index) }, attemptedAt: measuredAt, errors: options.failed ? [{ code: 'http', message: '站点返回 503', stage: 'http', retryAfterSeconds: null, metricId: null }] : [], nextAllowedAt: 0, nextAutoAt: 0, failures: 0, authPaused: false, refreshing: false }));
    const samples = (queryId: string) => !options.draining ? [] : [3, 2, 1].map((hoursAgo) => {
      const index = queries.findIndex(query => query.id === queryId);
      const at = Math.floor(now / 1000) - hoursAgo * 3600;
      const reading = result(index);
      reading.metrics = [{ ...reading.metrics[0], used: 800 - hoursAgo * 200, remaining: 200 + hoursAgo * 200 }];
      return { queryId, measuredAt: at, snapshot: { execution: execution(index), source: 'builtin:glm:1', attemptedAt: new Date(at * 1000).toISOString(), measuredAt: new Date(at * 1000).toISOString(), result: reading } };
    });
    const profile = (id: string, index: number) => ({ id, tool: 'claude_code', name: options.names?.[index] ?? (index ? '备用网关' : '主力订阅'), version: 1, revision: `r${index}`, inheritCommon: false, files: {}, suppressed: {}, nativeCredentials: {}, authentication: { kind: 'api_key' }, connection: { providerId: 'glm', interfaceFormat: 'anthropic_messages', baseUrl: options.host ?? (index ? 'https://backup.example.test/v1' : 'https://open.bigmodel.cn/api/anthropic'), model: options.models?.[index] ?? (index ? 'glm-5.3-air' : 'glm-5.3'), secretRef: null, authEnvVar: null } });
    const profiles = (options.names ?? ids).map((_, index) => profile(`p${index + 1}`, index));
    const codexProfiles = ['c1', 'c2'].map((id, index) => ({ ...profile(id, index), tool: 'codex', name: `Codex 配置 ${index + 1}` }));
    const callbacks = new Map<number, (event: unknown) => void>();
    let callbackId = 0;
    let progress: number | undefined;
    const applied: Record<string, string> = { claude_code: options.used ?? 'p1', codex: 'c1' };
    const apply = options.holdApply ? Promise.withResolvers<void>() : null;
    const quotas = options.holdQuotas ? Promise.withResolvers<void>() : null;
    const harness = {
      fileState: (options.fileState ?? 'match') as string, calls: [] as string[], applied: [] as string[], applyFails: !!options.applyFails, profiles,
      finish: null as null | (() => void), fail: null as null | (() => void), releaseLatest: null as null | (() => void),
      releaseApply: apply?.resolve, releaseQuotas: quotas?.resolve,
    };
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
          if (command === 'get_bootstrap' || command === 'set_language') return { preferences: { schema_version: 1, managed_tools: ['claude_code', 'codex'], theme: 'light', language: options.locale ?? 'zh' }, tools: [{ id: 'claude_code', name: claudeName }, { id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: ['claude_code', 'codex'].map(id => ({ id, name: id === 'codex' ? 'Codex' : claudeName, ...(options.bridge && id === 'claude_code' ? { acp: { state: 'supported', entry: { executable: 'claude-acp', dependency: { name: '@example/claude-acp', executable: 'claude-acp', installer: 'npm', installHint: 'npm install -g @example/claude-acp', helpUrl: null, obsoletePackage: null } } } } : {}), interfaceFormats: ['anthropic_messages'], management: { accounts: true, mcp: true, skills: true, agents: true, plugins: true, projectPlugins: true, memoryReason: '记忆目录尚未扫描' } })), managedIds: ['claude_code', 'codex'], preservedUnknown: [] };
          if (command === 'get_registered_tool_context') return { effectiveContextId: 'ctx', nativeContextError: null };
          if (command === 'acp_dependency_probe') return { status: 'installed', packageName: '@example/claude-acp', executable: 'claude-acp', path: '/Users/demo/.cliora/acp/bin/claude-acp', version: '0.41.0', managed: true, obsoletePackage: null, obsoletePath: null, detail: null };
          if (command === 'acp_dependency_latest_version') return '0.42.3';
          if (command === 'get_registered_tool_workspace') return {
            probe: { tool: args.toolId, latestVersionSupported: true, selectedPath: '/Users/demo/.local/bin/claude', installations: [{ path: '/Users/demo/.local/bin/claude', version: '2.1.300', status: 'available', source: 'native', detail: null }], nativeFiles: [{ role: 'settings', path: '/Users/demo/.claude/settings.json', format: 'json', writable: true, reason: null, sensitive: false }], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['anthropic_messages'], providerPresets: [], dependencies: [], installUrl: 'https://example.com/cli', upgradeHint: '', installCommand: null, upgradeCommand: options.noUpgrade ? null : 'claude update', nativeInstallCommand: null, npmInstallCommand: null, majorUpgrade: null },
            profiles: args.toolId === 'claude_code' ? structuredClone(profiles) : codexProfiles, common: null, snapshots: [{ role: 'settings', text: '{}', fingerprint: 'fp', error: null }], recoveryNeeded: [], customPath: null, effectiveContextId: 'ctx', appliedFileState: harness.fileState,
            binding: applied[args.toolId] === 'none' ? null : { scopeKey: 'global', tool: args.toolId, profileId: applied[args.toolId], profileVersion: 1, appliedProfileAvailable: true, appliedSummary: { profileVersion: 1, profileRevision: `r${Number(applied[args.toolId].slice(1)) - 1}`, authentication: { kind: 'api_key' }, contextId: null, providerId: 'glm', baseUrl: null, model: 'glm-5.3' }, commonVersion: null, commonRevision: null, managed: {} },
          };
          if (command === 'apply_registered_native_profile') {
            harness.applied.push(args.profileId);
            await (apply?.promise ?? wait(options.applyMs));
            if (harness.applyFails) throw { message: '写入失败：没有权限' };
            applied[args.toolId] = args.profileId;
            harness.fileState = 'match';
            return { transactionId: 'apply', changedFiles: [], status: 'written_for_next_session' };
          }
          if (command === 'cli_latest_version') { if (options.holdLatest && args.toolId === 'claude_code') await new Promise<void>(resolve => { harness.releaseLatest = resolve; }); return options.latest ?? '2.1.314'; }
          if (command === 'maintain_registered_cli') {
            if (progress) callbacks.get(progress)?.({ payload: { toolId: args.toolId, output: 'Downloading package…\nRunning postinstall…' } });
            return new Promise((resolve, reject) => { harness.finish = () => resolve({ output: 'completed', version: '2.1.314' }); harness.fail = () => reject({ message: '网络中断' }); });
          }
          if (command === 'cancel_cli_maintenance') { harness.fail?.(); return null; }
          if (command === 'list_usage_queries') { await quotas?.promise; return options.noQuota ? [] : queries; }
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
  if (options.editor) await installConfigurationProtocol(page);
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name: options.locale === 'en' ? 'Tools' : '工具', exact: true }).click();
  if (options.noQuota || options.holdQuotas) await expect(page.locator('[data-profile-id="p2"]')).toBeVisible();
  else await expect(page.locator(`[data-profile-id="${options.names?.length === 1 ? 'p1' : 'p2'}"] [role="progressbar"]`).first()).toBeVisible();
}

/** Leaves the page and comes back. */
async function reenter(page: Page) {
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.locator('[data-tools-board]')).toBeHidden();
  await nav.getByRole('button', { name: '工具', exact: true }).click();
  await expect(page.locator('[data-tools-board]')).toBeVisible();
}

/** Resizes the window and waits until the page has been laid out and its observers have answered. */
async function resize(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
const setDensity = (page: Page, density: string) => page.evaluate(value => { document.documentElement.dataset.density = value; }, density);
/** Accessible names of the buttons and tabs inside `target` that are not completely in the window. */
const outOfView = (page: Page, selector: string) => page.locator(selector).evaluateAll(nodes => nodes.flatMap((node) => {
  const box = node.getBoundingClientRect();
  const shown = box.width > 0 && box.height > 0 && box.left >= 0 && box.top >= 0 && box.right <= innerWidth + .5 && box.bottom <= innerHeight + .5;
  return shown ? [] : [node.getAttribute('aria-label') ?? node.textContent ?? ''];
}));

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
test('two dual-quota configurations fit the first screen of the reported windows', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, { ageMinutes: 600, draining: true });
  await expect(page.locator('[data-quota-depletion]')).toHaveCount(2);
  const row = page.locator('[data-profile-id="p1"]');
  for (const [width, height] of [[1160, 780], [940, 770]]) {
    const where = `${width}x${height}`;
    await resize(page, width, height);
    const screen = await firstScreen(page);
    expect(screen, where).toMatchObject({ configurations: 2, metrics: 4 });
    // One line of CLI cards stands above the tabs, instead of a second sidebar.
    expect(screen.firstCardTop, where).toBeLessThanOrEqual(width === 1160 ? 240 : 290);
    expect(await page.evaluate(() => document.getElementById('main')!.scrollTop), where).toBe(0);
    // The name with its state, the model with its source below, and both quotas of a plan under each other in one row.
    const middle = async (text: string) => { const box = (await row.getByText(text, { exact: true }).first().boundingBox())!; return box.y + box.height / 2; };
    const [name, model] = [await middle('主力订阅'), await middle('glm-5.3')];
    expect(Math.abs(await middle('正在使用') - name), where).toBeLessThanOrEqual(4);
    expect(Math.abs(await middle('API 密钥 · open.bigmodel.cn') - model), where).toBeLessThanOrEqual(4);
    expect(model - name, where).toBeGreaterThan(12);
    expect(model - name, where).toBeLessThanOrEqual(30);
    const [hour, week] = await Promise.all(['hour', 'week'].map(id => row.locator(`[data-quota-metric="${id}"]`).boundingBox()));
    expect(week!.x, where).toBe(hour!.x);
    expect(week!.y, where).toBeGreaterThanOrEqual(hour!.y + hour!.height - 1);
    // Beside the name and not below it, so a row with two quotas is as high as one without.
    if (width === 1160) {
      expect((await row.boundingBox())!.height, where).toBeLessThanOrEqual(70);
      expect(hour!.x, where).toBeGreaterThan((await row.getByRole('button', { name: '主力订阅', exact: true }).boundingBox())!.x + 200);
    }
  }
});

test('the header is short and folds the secondary list actions into a menu when it is tight', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 800 });
  await setup(page);
  const chrome = page.locator('[data-workspace-chrome]');
  const toolbar = page.locator('[data-tools-toolbar]');
  await expect(page.getByRole('heading', { name: '工具', level: 1 })).toBeFocused();
  // The scope names what it affects.
  await expect(page.locator('[data-tools-scope]')).toContainText('作用于');
  await expect(toolbar.getByRole('button', { name: '配置范围' })).toContainText('全局配置所有项目');
  await expect(toolbar.getByRole('button', { name: '配置范围' })).toHaveAttribute('title', '对这台电脑上所有没有单独设置的项目生效');
  for (const width of [1360, 1160, 940, 720]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(async () => (await chrome.boundingBox())!.height, { message: `${width}px` }).toBeLessThanOrEqual(width === 720 ? 160 : 124);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await expect(toolbar.getByRole('button', { name: '新建配置', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(toolbar.getByRole('button', { name: '配置范围' })).toBeInViewport({ ratio: 1 });
  }
  await expect(toolbar.getByRole('button', { name: '通用配置', exact: true })).toBeHidden();
  const more = toolbar.getByRole('button', { name: '更多配置操作' });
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
const allTabsFit = { zh: [720, 760, 780, 1024], en: [720, 900, 1024, 1160] };
for (const [locale, widths] of Object.entries(allTabsFit)) test(`all seven capability tabs are completely visible without scrolling (${locale})`, async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 780 });
  await setup(page, { locale });
  const tabs = page.locator('[data-tools-taskbar]').getByRole('tablist');
  await expect(tabs.getByRole('tab')).toHaveCount(7);
  for (const width of widths) {
    await page.setViewportSize({ width, height: 780 });
    await expect.poll(() => tabs.evaluate(node => node.scrollWidth - node.clientWidth), { message: `${width}px` }).toBeLessThanOrEqual(0);
    expect(await outOfView(page, '[data-tools-taskbar] [role="tab"]'), `${width}px`).toEqual([]);
  }
});

test('the diagnostics stay open when checking again clears the problem', async ({ page }) => {
  await setup(page, { fileState: 'changed', latest: '2.1.300' });
  const header = page.locator('[data-workspace-chrome]');
  const trigger = header.getByRole('button', { name: '工具诊断' });
  const dialog = page.getByRole('dialog', { name: '工具诊断' });
  const problem = dialog.getByRole('alert');
  await expect(header.locator('[data-install-status]')).toHaveText('2.1.300已是最新');
  // Nothing moved: the focus goes back to the button that opened the dialog.
  await trigger.click();
  await expect(problem).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  await page.evaluate(() => { (window as any).densityHarness.fileState = 'match'; });
  await dialog.getByRole('button', { name: '重新检测' }).click();
  // The result of the check is read in the same dialog, and the keyboard is still in it.
  await expect(problem).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '重新检测' })).toBeEnabled();
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.evaluate(node => node.contains(document.activeElement))).toBe(true);
  // The button went into the closed rows meanwhile; the one that opens them takes the focus.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeHidden();
  await expect(header.getByRole('button', { name: '安装与更新', exact: true })).toBeFocused();
});

test('the diagnostics stay open when the latest version arrives late', async ({ page }) => {
  await setup(page, { fileState: 'changed', holdLatest: true });
  const header = page.locator('[data-workspace-chrome]');
  const dialog = page.getByRole('dialog', { name: '工具诊断' });
  await header.getByRole('button', { name: '工具诊断' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect.poll(() => page.evaluate(() => !!(window as any).densityHarness.releaseLatest)).toBe(true);
  await page.evaluate(() => (window as any).densityHarness.releaseLatest());
  // The page behind the dialog has its update entry now.
  await expect(header.locator('[data-update-entry][data-split]')).toHaveCount(1);
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect.poll(() => dialog.evaluate(node => node.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(header.getByRole('button', { name: '更新到 2.1.314' })).toBeVisible();
  await expect(header.getByRole('button', { name: '安装与更新', exact: true })).toBeFocused();
});

test('a newer version without a way to update is still named on the header line', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 780 });
  await setup(page, { noUpgrade: true });
  const header = page.locator('[data-workspace-chrome]');
  await expect(header.locator('[data-install-status]')).toHaveText('2.1.300最新 2.1.314');
  await expect(header.locator('[data-install-status]').getByText('最新 2.1.314')).toBeInViewport({ ratio: 1 });
  await expect(header.locator('[data-update-entry]').getByRole('button')).toHaveCount(1);
});

test('an outdated reading is stated once, claims no failure and leaves no bare reset', async ({ page }) => {
  await setup(page, { ageMinutes: 600, noReset: true });
  const row = page.locator('[data-profile-id="p1"]');
  await expect(row.getByTitle(/^更新于 .+ · 已过期$/)).toHaveCount(1);
  await expect(row.getByText(/过期/)).toHaveCount(1);
  await expect(row).not.toContainText('没有更新');
  await expect(row.getByRole('alert')).toHaveCount(0);
  await expect(row).not.toContainText('重置');
  await expect(row).not.toContainText('滚动恢复');
  await row.locator('[data-quota-summary]').click();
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
  await row.locator('[data-quota-summary]').click();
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
  const before = await firstScreen(page);
  await cli.getByRole('button', { name: '更新', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  const progress = page.locator('[data-workspace-chrome] [data-maintenance-inline]');
  await expect(progress).toBeVisible();
  // The rows it was started from close, so the configurations move up and never down.
  await expect(cli).toBeHidden();
  const during = await firstScreen(page);
  expect(during.firstCardTop).toBeLessThan(before.firstCardTop);
  expect(during.firstCardTop).toBeLessThanOrEqual(240);
  await expect(progress.getByRole('button', { name: '取消安装' })).toBeInViewport({ ratio: 1 });
  await expect(progress.getByRole('button', { name: '查看日志' })).toBeInViewport({ ratio: 1 });
  expect(await firstScreen(page)).toMatchObject({ configurations: 2, metrics: 4 });
  const covered = await page.locator('[data-profile-id] button').evaluateAll((buttons) => buttons.filter((button) => {
    const box = button.getBoundingClientRect();
    if (!box.width) return false;
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return !top || !(button.contains(top) || top.contains(button));
  }).length);
  expect(covered).toBe(0);
  // Another capability tab keeps the same line.
  await page.getByRole('tab', { name: '账号', exact: true }).click();
  await expect(page.locator('[data-maintenance-inline]')).toHaveCount(1);
  await expect(page.locator('[data-workspace-chrome] [data-maintenance-inline]')).toBeVisible();
  await page.evaluate(() => (window as any).densityHarness.finish());
  await expect(page.locator('[data-maintenance-inline]')).toContainText('当前版本 2.1.314');
});

test('the English page keeps the same header without overflow', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 780 });
  await setup(page, { locale: 'en', ageMinutes: 600, draining: true });
  await expect(page.getByTitle(/^Updated at .+ · out of date$/)).toHaveCount(2);
  await expect(page.locator('[data-quota-depletion]').first()).toHaveText(/before the reset$/);
  expect((await page.locator('[data-workspace-chrome]').boundingBox())!.height).toBeLessThanOrEqual(124);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});

test('the configurations are one choice: the one in use leads and is checked, a line opens for editing', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, { used: 'p2' });
  const rows = page.locator('[data-profile-id]');
  // Stored as p1, p2; p2 is in use.
  expect(await rows.evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.profileId))).toEqual(['p2', 'p1']);
  const group = page.getByRole('radiogroup', { name: '选择要使用的配置' });
  const used = group.getByRole('radio', { name: '使用配置 备用网关' });
  const other = group.getByRole('radio', { name: '使用配置 主力订阅' });
  await expect(used).toBeChecked();
  await expect(other).not.toBeChecked();
  // Arrows only move: a choice writes files, so it takes Enter or Space.
  await used.focus();
  await page.keyboard.press('ArrowDown');
  await expect(other).toBeFocused();
  await expect(used).toBeChecked();
  const applied = () => page.evaluate(() => (window as any).densityHarness.calls.filter((command: string) => command === 'apply_registered_native_profile').length);
  expect(await applied()).toBe(0);
  await page.keyboard.press('Space');
  await expect(other).toBeChecked();
  // Rows stay where they are while the list is open; the next visit leads with the one in use.
  expect(await rows.evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.profileId))).toEqual(['p2', 'p1']);
  expect(await applied()).toBe(1);
  await reenter(page);
  await expect(rows.first()).toHaveAttribute('data-profile-id', 'p1');
  // Clicking the line beside the name opens the editor and applies nothing.
  await rows.nth(1).getByText('glm-5.3-air', { exact: true }).click();
  await expect(page.getByRole('dialog', { name: '修改配置 · 备用网关' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  expect(await applied()).toBe(1);
  // The raw file is kept in the configuration toolbar instead of a redundant card below the rows.
  await expect(page.locator('[data-tools-overview]')).toHaveCount(0);
  await expect(group.getByText('正在使用的文件')).toHaveCount(0);
  await page.locator('[data-tools-toolbar]').getByRole('button', { name: '正在使用的文件', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '修改正在使用的文件' })).toBeVisible();
});

test('the row for a typed value keeps its divider and shows the keyboard cursor in both themes', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page);
  await page.locator('[data-tools-scope]').getByRole('button', { name: '配置范围' }).click();
  const option = page.getByRole('option').first();
  await expect(option).toBeVisible();
  // Pickers that accept a typed value mark its row; here an ordinary option takes the same marks.
  const look = (create: boolean, active: boolean) => option.evaluate((node, { create, active }) => {
    const row = node.cloneNode(true) as HTMLElement;
    row.toggleAttribute('data-create', create);
    if (active) row.dataset.active = 'true'; else delete row.dataset.active;
    row.setAttribute('aria-selected', 'false');
    node.before(row);
    const result = { outline: getComputedStyle(row).boxShadow, divider: getComputedStyle(row, '::after').height, color: getComputedStyle(row, '::after').backgroundColor };
    row.remove();
    return result;
  }, { create, active });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    const [plain, cursor, typed] = [await look(false, true), await look(true, true), await look(true, false)];
    expect(plain.outline, theme).toContain('inset');
    expect(cursor.outline, theme).toBe(plain.outline);
    expect(typed.outline, theme).toBe('none');
    for (const row of [cursor, typed]) { expect(row.divider, theme).toBe('1px'); expect(row.color, theme).not.toBe('rgba(0, 0, 0, 0)'); }
  }
});

test('a wide page keeps one configuration a line, with the quotas under each other', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await setup(page, { used: 'none' });
  for (const [width, height] of [[1920, 1080], [2560, 1440], [1160, 780]]) {
    await resize(page, width, height);
    const [first, second] = await Promise.all(['p1', 'p2'].map(id => page.locator(`[data-profile-id="${id}"]`).boundingBox()));
    expect(second!.x, `${width}px`).toBe(first!.x);
    expect(second!.y, `${width}px`).toBe(first!.y + first!.height);
    expect(first!.width, `${width}px`).toBeLessThanOrEqual(1360);
    const bars = await page.locator('[data-profile-id] [role="progressbar"]').evaluateAll(nodes => nodes.map((node) => { const box = node.getBoundingClientRect(); return [Math.round(box.left), Math.round(box.right)].join('-'); }));
    expect(bars, `${width}px`).toHaveLength(4);
    expect(new Set(bars).size, `${width}px`).toBe(1);
  }
});

const ordinary = { ageMinutes: 600, names: ['日常开发', 'Backup plan', 'Review only'], models: ['claude-opus-5-5', 'claude-sonnet-4-5-20250929', 'claude-opus-5-5'], host: 'https://relay.example.test' };
const rowStates = ['active', 'external', 'unconfirmed', 'pending', 'saved'] as const;
const foldSidebar = async (page: Page, folded: boolean) => {
  if (folded) await page.keyboard.press('ControlOrMeta+\\');
  await expect(page.locator('.shell')).toHaveAttribute('data-sidebar-collapsed', String(folded));
};
/** Brings the first configuration into this state without loading the page again; 'saved' puts p2 in use. */
async function showState(page: Page, state: typeof rowStates[number]) {
  await page.evaluate(async (state) => {
    const harness = (window as any).densityHarness;
    if (state === 'saved') await (window as any).__TAURI_INTERNALS__.invoke('apply_registered_native_profile', { toolId: 'claude_code', profileId: 'p2' });
    harness.fileState = state === 'external' ? 'changed' : state === 'unconfirmed' ? 'unknown' : 'match';
    harness.profiles[0].version = state === 'pending' ? 2 : 1;
    window.dispatchEvent(new Event('focus'));
  }, state);
  await expect(page.locator('[data-profile-id="p1"]')).toHaveAttribute('data-profile-state', state);
}

// ---------- What a configuration is: its name, model and source ----------

// An ellipsis is no overflow, so only the width that is left shows whether a text can be read. The one in use
// also has the arrow for its version details, and a warning adds a long badge and what to do about it.
for (const locale of ['zh', 'en'] as const) {
  test(`ordinary names, models and sources are whole beside the quotas (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 780 });
    await setup(page, { ...ordinary, locale });
    await expect(page.locator('[data-profile-id="p1"] summary').first()).toBeVisible();
    const found: Record<string, string[]> = {};
    // Folding the sidebar only gives the rows more room, so the warning is measured in the tighter layout.
    for (const [fileState, folded] of [['match', false], ['unknown', false], ['unknown', true]] as const) {
      if (folded) await foldSidebar(page, true);
      await showState(page, fileState === 'match' ? 'active' : 'unconfirmed');
      for (const width of folded ? [1160, 1440] : [720, 1160, 1440, 1920]) {
        await page.setViewportSize({ width, height: 780 });
        const problems = await page.locator('[data-tools-board]').evaluate(async (board) => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const old = document.documentElement.dataset.density!;
          const wrong: string[] = [];
          for (const density of ['standard', 'relaxed']) {
            document.documentElement.dataset.density = density;
            const texts = [...board.querySelectorAll<HTMLElement>('[class*="profileName"], [class*="profileMeta"] > [title]')];
            if (texts.length !== 9) wrong.push(`${texts.length} texts`);
            for (const node of texts) if (node.scrollWidth > node.clientWidth) wrong.push(`${density}: ${node.clientWidth} of ${node.scrollWidth}px of "${node.textContent}"`);
          }
          document.documentElement.dataset.density = old;
          const rows = [...board.querySelectorAll('[data-profile-id]')];
          if (innerWidth >= 1160 && rows.some(row => row.getBoundingClientRect().bottom > innerHeight)) wrong.push('a configuration is below the first screen');
          return wrong;
        });
        if (problems.length) found[`${width} ${folded ? 'folded' : 'open'}, file ${fileState}`] = problems;
      }
    }
    expect(found).toEqual({});
  });
}

// ---------- The height of a row depends on the page, never on its state ----------

// Widths at which the wording of a button changed the lines of a quota, both sides of the breakpoints and the usual
// windows. A folded sidebar gives the rows 192px more, so its widths repeat other rooms than the open one's. With
// CLIORA_LAYOUT_SCAN set, every 8px from 720 to 2560 for both.
const stateCases = [
  { locale: 'zh', folded: false, widths: [720, 780, 860, 1160, 1440, 1552, 1656, 1920] },
  { locale: 'en', folded: true, widths: [720, 860, 1160, 1280, 1440, 1488, 1552, 1920] },
] as const;
const scanWidths = Array.from({ length: 231 }, (_, index) => 720 + index * 8);
for (const { locale, folded, widths } of process.env.CLIORA_LAYOUT_SCAN ? (['zh', 'en'] as const).flatMap(locale => [false, true].map(folded => ({ locale, folded, widths: scanWidths }))) : stateCases) test(`a configuration is as tall in every state (${locale}, sidebar ${folded ? 'folded' : 'open'})`, async ({ page }) => {
  if (process.env.CLIORA_LAYOUT_SCAN) test.setTimeout(900_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page, { ...ordinary, locale });
  await foldSidebar(page, folded);
  const seen: Record<string, Record<string, number[]>> = {};
  for (const state of rowStates) {
    await showState(page, state);
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      const heights = await page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const old = document.documentElement.dataset.density!;
        const result: Record<string, number[]> = {};
        for (const density of ['compact', 'standard', 'relaxed']) {
          document.documentElement.dataset.density = density;
          result[density] = [...document.querySelectorAll('[data-profile-id]')].map(row => row.getBoundingClientRect().height);
        }
        document.documentElement.dataset.density = old;
        return result;
      });
      for (const [density, rows] of Object.entries(heights)) (seen[`${width}px ${density}`] ??= {})[state] = rows;
    }
  }
  const uneven = Object.entries(seen).flatMap(([where, states]) => {
    const spread = states.active.map((_, row) => { const all = Object.values(states).map(rows => rows[row]); return Math.max(...all) - Math.min(...all); });
    return spread.some(value => value > .5) ? [`${where}: ${spread.map(value => value.toFixed(1)).join(', ')}`] : [];
  });
  expect(uneven).toEqual([]);
});

// That the rows are as tall in every state is measured above; here the page really applies, once by using another
// configuration and once by applying the one in use again.
for (const [locale, width, density, folded, fileState] of [
  ['zh', 1656, 'standard', false, 'match'], ['en', 1480, 'relaxed', true, 'match'], ['en', 1552, 'standard', true, 'unknown'], ['en', 1744, 'standard', false, 'changed'],
] as const) test(`using or applying again moves no other row (${locale}, ${width}px, ${density}, file ${fileState})`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  await setup(page, { ...ordinary, locale, density, fileState });
  await foldSidebar(page, folded);
  const places = () => page.locator('[data-profile-id]').evaluateAll(nodes => nodes.map((node) => { const box = node.getBoundingClientRect(); return [box.top, box.height]; }));
  const target = fileState === 'match' ? 'p2' : 'p1';
  const button = page.locator(`[data-profile-id="${target}"]`).getByRole('button', { name: fileState === 'match' ? (locale === 'en' ? 'Use' : '使用') : locale === 'en' ? 'Apply again' : '重新应用', exact: true });
  await button.hover();
  const before = await places();
  await button.click();
  await expect(page.locator(`[data-profile-id="${target}"]`)).toHaveAttribute('data-profile-state', 'active');
  const after = await places();
  const moved = after.map(([top, height], row) => Math.max(Math.abs(top - before[row][0]), Math.abs(height - before[row][1])));
  expect(Math.max(...moved), JSON.stringify(moved)).toBeLessThanOrEqual(1);
});

test('an outdated reading stays on one line and keeps its time in the tooltip', async ({ page }) => {
  await page.setViewportSize({ width: 1260, height: 780 });
  await setup(page, { ...ordinary, locale: 'en', density: 'standard', fileState: 'unknown' });
  const notes = page.locator('[data-quota-summary] [title*="out of date"]:not(summary)');
  await expect(notes).toHaveCount(2);
  for (const width of [1260, 720, 1920]) {
    await resize(page, width, 780);
    // Short enough to be whole at any width: one line, and nothing of it cut by the column.
    expect(await notes.evaluateAll(nodes => nodes.map((node) => {
      const box = node.getBoundingClientRect();
      const column = node.closest('[class*="note"]')!.getBoundingClientRect();
      return [node.textContent, box.height <= 20, box.right <= column.right + 1];
    })), `${width}px`).toEqual([['Out of date', true, true], ['Out of date', true, true]]);
  }
  await expect(notes.first()).toHaveAttribute('title', /^Updated at \d+\/\d+\/\d{4}, \d+:\d+:\d+ [AP]M · out of date$/);
});

// The name had 124px and "Status unconfirmed" 52 of its 122px in the first of them.
test('a long name leaves its warning a wording that is whole', async ({ page }) => {
  await page.setViewportSize({ width: 780, height: 780 });
  await setup(page, { ...ordinary, names: [longNames.en, 'Backup plan', 'Review only'], locale: 'en', density: 'relaxed', fileState: 'unknown' });
  const row = page.locator('[data-profile-id="p1"]');
  const badges = row.locator('[class*="profileTitle"] [data-tone="warning"]');
  const problems = () => badges.evaluateAll((nodes) => {
    const shown = nodes.filter((node) => {
      const clip = node.closest('[class*="profileTitle"] > *')!.getBoundingClientRect();
      const box = node.getBoundingClientRect();
      return box.width > 1 && box.top < clip.bottom - 1 && Math.min(box.right, node.parentElement!.getBoundingClientRect().right) - box.left > 1;
    });
    if (shown.length !== 1) return [`${shown.length} wordings`];
    const label = shown[0].querySelector<HTMLElement>('[class*="label"]')!;
    return label.clientWidth < label.scrollWidth ? [`${label.clientWidth} of ${label.scrollWidth}px`] : [];
  });
  for (const state of ['unconfirmed', 'external'] as const) {
    await showState(page, state);
    await expect(row.locator('[class*="profileTitle"] [title*="again"]')).toHaveAttribute('title', state === 'unconfirmed' ? /^Status unconfirmed\n/ : /^Native file changed outside Cliora\n/);
    for (const [width, density, readable] of [[780, 'relaxed', 116], [744, 'relaxed', 0], [1160, 'standard', 0], [1440, 'standard', 0]] as const) {
      await setDensity(page, density);
      await resize(page, width, 780);
      await expect.poll(problems, { message: `${state}, ${width}px ${density}` }).toEqual([]);
      const name = await row.getByRole('button', { name: longNames.en, exact: true }).evaluate(node => node.clientWidth);
      if (state === 'unconfirmed') expect(name, `${width}px ${density}`).toBeGreaterThanOrEqual(readable);
    }
  }
  await setDensity(page, 'relaxed');
  await resize(page, 780, 780);
  await foldSidebar(page, true);
  await expect.poll(problems, { message: 'external, folded' }).toEqual([]);
});

// ---------- A folded quota line: name, bar and number first ----------

/** Names of quotas of which less is visible than the whole name or a readable part of it. */
const hiddenNames = (page: Page) => page.locator('[data-quota-metric]').evaluateAll(nodes => nodes.flatMap((node) => {
  const label = node.querySelector<HTMLElement>('[title]')!;
  const bar = node.querySelector<HTMLElement>('[role="progressbar"]')!;
  const wrong = [];
  if (label.clientWidth < Math.min(label.scrollWidth, 100)) wrong.push(`${label.title}: ${label.clientWidth} of ${label.scrollWidth}px`);
  if (bar.clientWidth < 48) wrong.push(`${label.title}: the bar has ${bar.clientWidth}px`);
  return wrong;
}));

for (const locale of ['zh', 'en'] as const) {
  test(`folded quota lines keep their name, bar and number (${locale})`, async ({ page }) => {
    const found: Record<string, string[]> = {};
    for (const longQuotas of [false, true]) {
      await page.setViewportSize({ width: 1160, height: 900 });
      await setup(page, { locale, longQuotas });
      for (const width of [720, 1160, 1440, 1920]) {
        await resize(page, width, 900);
        for (const density of ['compact', 'standard', 'relaxed']) {
          await setDensity(page, density);
          const problems = [...await textProblems(page.locator('[data-tools-board]')), ...await hiddenNames(page)];
          if (problems.length) found[`${width} ${density}${longQuotas ? ' long' : ''}`] = problems;
        }
      }
    }
    expect(found).toEqual({});
  });
}

test('used-up, nearly used-up and exceeded quotas each say so', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.addInitScript(() => { (window as any).usedOverride = { p1: [1003, 930], p2: [1000, 500] }; });
  await setup(page);
  const metric = (profile: string, id: string) => page.locator(`[data-profile-id="${profile}"] [data-quota-metric="${id}"]`);
  const over = metric('p1', 'hour');
  await expect(over).toHaveAttribute('data-level', 'over');
  await expect(over.getByText('已超额', { exact: true })).toBeVisible();
  await expect(over.getByText('已超额', { exact: true }).locator('svg')).toHaveCount(1);
  await expect(over).toContainText('已用 100.3%');
  await expect(over).toContainText('剩余 -3 次');
  await expect(over.getByRole('progressbar')).toHaveAttribute('aria-valuetext', '剩余 -3 次 · 已用 100.3% · 已超额');
  await expect(metric('p1', 'week').getByText('即将用尽', { exact: true })).toBeVisible();
  await expect(metric('p2', 'hour').getByText('已用尽', { exact: true })).toBeVisible();
  await expect(metric('p2', 'week')).toHaveAttribute('data-level', 'normal');
  const color = (profile: string, id: string) => metric(profile, id).locator('[role="progressbar"] > span').evaluate(node => getComputedStyle(node).backgroundColor);
  expect(new Set([await color('p1', 'hour'), await color('p1', 'week'), await color('p2', 'week')]).size).toBe(3);
});

test('the number of an exceeded quota ends where the others end, however long the name is', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await page.addInitScript(() => { (window as any).usedOverride = { p1: [1003, 930], p2: [1000, 500] }; });
  await setup(page, { longQuotas: true });
  for (const width of [720, 1160, 1920]) {
    await resize(page, width, 900);
    const lines = await page.locator('[data-quota-metric]').evaluateAll(nodes => nodes.map((node) => {
      const bar = node.querySelector('[role="progressbar"]')!.getBoundingClientRect();
      const value = node.querySelector('strong')!.getBoundingClientRect();
      const line = node.getBoundingClientRect();
      return { level: (node as HTMLElement).dataset.level, profile: node.closest<HTMLElement>('[data-profile-id]')!.dataset.profileId!, bar: [bar.left, bar.right].map(Math.round).join('-'), end: Math.round(value.right), height: Math.round(line.height) };
    }));
    expect(new Set(lines.map(item => item.level)), `${width}px`).toEqual(new Set(['over', 'near', 'spent', 'normal']));
    // One line each; the bars and numbers of one plan stand under each other.
    expect(lines.filter(item => item.height > 22), `${width}px`).toEqual([]);
    for (const profile of ['p1', 'p2']) {
      const own = lines.filter(item => item.profile === profile);
      expect(own, `${width}px`).toHaveLength(3);
      expect(new Set(own.map(item => item.bar)).size, `${width}px ${profile}`).toBe(1);
      expect(new Set(own.map(item => item.end)).size, `${width}px ${profile}`).toBe(1);
    }
  }
});

// ---------- Using a configuration must not move the list under the pointer ----------

const rowOrder = (page: Page) => page.locator('[data-profile-id]').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.profileId));
const rowTops = (page: Page) => page.locator('[data-profile-id]').evaluateAll(nodes => nodes.map(node => { const box = node.getBoundingClientRect(); return [Math.round(box.top), Math.round(box.height)]; }));
const appliedIds = (page: Page) => page.evaluate(() => (window as any).densityHarness.applied as string[]);
const radio = (page: Page, id: string) => page.locator(`[data-profile-id="${id}"]`).getByRole('radio');
const threeNames = ['主力订阅', '备用网关', '项目网关', '实验网关'];

type Again = 'touch' | 'mouse' | 'keyboard';

/** Use the original coordinates even if the first press moved the list. */
async function chooseTwice(page: Page, input: Again, id: string, between: number | 'double' | (() => Promise<void>)) {
  const use = page.locator(`[data-profile-id="${id}"]`).getByRole('button', { name: '使用', exact: true });
  const box = (await use.boundingBox())!;
  const point = [box.x + box.width / 2, box.y + box.height / 2] as const;
  if (between === 'double') return page.mouse.dblclick(...point);
  const press = () => input === 'touch' ? page.touchscreen.tap(...point)
    : input === 'mouse' ? page.mouse.click(...point) : page.keyboard.press('Enter');
  if (input === 'keyboard') await use.focus();
  await press();
  if (typeof between === 'function') await between();
  // A second press during the write, just after it or well after it is the actual interaction.
  else if (between > 0) await page.waitForTimeout(between);
  await press();
}

// Cover both layouts, all densities, a slow write and a real double click once each.
for (const [width, density, used, applyMs, delay] of [
  [1160, 'standard', 'p1', 100, 'double'],
  [720, 'relaxed', 'p1', 100, 800],
  [1160, 'compact', 'p1', 100, 400],
  [1160, 'standard', 'none', 100, 150],
  [1160, 'standard', 'p1', 300, 150],
  [1920, 'standard', 'p1', 30, 'double'],
] as const) {
  test(`a second click in the same place never uses another configuration (${width}px, ${density}, ${used}, ${delay})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await setup(page, { names: threeNames, applyMs, density, used });
    const order = await rowOrder(page);
    await page.locator('[data-profile-id="p3"]').hover();
    const tops = await rowTops(page);
    await page.evaluate(() => { for (const row of document.querySelectorAll('[data-profile-id]')) (row as any).sameNode = true; });
    await chooseTwice(page, 'mouse', 'p3', delay);
    await expect(radio(page, 'p3')).toBeChecked();
    // Nothing else may follow from the second click, even after another full write.
    await page.waitForTimeout(applyMs + 100);
    expect(await appliedIds(page)).toEqual(['p3']);
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    expect(await rowOrder(page)).toEqual(order);
    expect(await rowTops(page)).toEqual(tops);
    expect(await page.locator('[data-profile-id]').evaluateAll(rows => rows.every(row => (row as any).sameNode))).toBe(true);
    await expect(radio(page, 'p3')).toBeFocused();
    await reenter(page);
    await expect.poll(async () => (await rowOrder(page))[0]).toBe('p3');
  });
}

test('the focus stays on the chosen configuration for the mouse, Enter, Space and arrows', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames, applyMs: 50 });
  const use = (id: string) => page.locator(`[data-profile-id="${id}"]`).getByRole('button', { name: '使用', exact: true });
  await use('p3').click();
  await expect(radio(page, 'p3')).toBeChecked();
  await expect(radio(page, 'p3')).toBeFocused();
  await use('p2').focus();
  await page.keyboard.press('Enter');
  await expect(radio(page, 'p2')).toBeChecked();
  await expect(radio(page, 'p2')).toBeFocused();
  // Go on from there: an arrow moves, Space and Enter choose, and the focus is never lost.
  await page.keyboard.press('ArrowDown');
  const next = (await rowOrder(page))[(await rowOrder(page)).indexOf('p2') + 1]!;
  await expect(radio(page, next)).toBeFocused();
  await page.keyboard.press('Space');
  await expect(radio(page, next)).toBeChecked();
  await expect(radio(page, next)).toBeFocused();
  await page.keyboard.press('Home');
  await expect(radio(page, 'p1')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(radio(page, 'p1')).toBeChecked();
  await expect(radio(page, 'p1')).toBeFocused();
  expect(await appliedIds(page)).toEqual(['p3', 'p2', next, 'p1']);
});

test('a failed use keeps the choice, the order and the focus, and can be tried again', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames, applyMs: 50, applyFails: true });
  const order = await rowOrder(page);
  await page.locator('[data-profile-id="p3"]').hover();
  const tops = await rowTops(page);
  await radio(page, 'p3').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('写入失败：没有权限')).toBeVisible();
  await expect(radio(page, 'p1')).toBeChecked();
  await expect(radio(page, 'p3')).not.toBeChecked();
  await expect(radio(page, 'p3')).toBeFocused();
  expect(await rowOrder(page)).toEqual(order);
  expect(await rowTops(page)).toEqual(tops);
  await page.evaluate(() => { (window as any).densityHarness.applyFails = false; });
  await page.keyboard.press('Enter');
  await expect(radio(page, 'p3')).toBeChecked();
  await expect(radio(page, 'p3')).toBeFocused();
});

test('added, renamed, deleted and externally changed configurations keep the other rows in order', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames });
  await page.locator('[data-profile-id="p3"]').hover();
  const tops = await rowTops(page);
  const change = (run: string) => page.evaluate((run) => { new Function('list', run)((window as any).densityHarness.profiles); window.dispatchEvent(new Event('focus')); }, run);
  // Saving stores a renamed one last; it stays in its place here.
  await change("const [item] = list.splice(1, 1); list.push({ ...item, name: '改过的名称' });");
  await expect(page.locator('[data-profile-id="p2"]')).toContainText('改过的名称');
  expect(await rowOrder(page)).toEqual(['p1', 'p2', 'p3', 'p4']);
  // A new one goes after every row, whatever it is.
  await change("list.unshift({ ...list[0], id: 'p9', name: '新的配置' });");
  await expect(page.locator('[data-profile-id="p9"]')).toBeVisible();
  expect(await rowOrder(page)).toEqual(['p1', 'p2', 'p3', 'p4', 'p9']);
  expect((await rowTops(page)).slice(0, 4)).toEqual(tops);
  await change("list.splice(list.findIndex(item => item.id === 'p4'), 1);");
  await expect(page.locator('[data-profile-id="p4"]')).toHaveCount(0);
  expect(await rowOrder(page)).toEqual(['p1', 'p2', 'p3', 'p9']);
  expect((await rowTops(page)).slice(0, 3)).toEqual(tops.slice(0, 3));
});

// ---------- Long names and narrow windows ----------

const longNames = { zh: '面向跨境电商项目的长期稳定备用网关配置'.repeat(4).slice(0, 60), en: 'Team gateway for the long running checkout migration project, west', huge: 'Backup gateway for the quarterly planning workspace '.repeat(6).slice(0, 300).trim() };

test('a long configuration name starts at its first character and is whole on hover', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 900 });
  await setup(page, { names: [longNames.zh, longNames.huge, longNames.en] });
  for (const width of [720, 900, 1160, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await expectReadable(page.locator('[data-tools-board]'), `${width}px`);
    for (const [id, name] of [['p1', longNames.zh], ['p2', longNames.huge], ['p3', longNames.en]] as const) {
      const button = page.locator(`[data-profile-id="${id}"]`).getByRole('button', { name, exact: true });
      await expect(button).toHaveAttribute('title', name);
      // At least eight characters of it can be read, from the first one on.
      expect(await textProblems(button, { lead: 8 }), `${width}px ${id}`).toEqual([]);
    }
  }
});

for (const [locale, kind] of [['zh', 'zh'], ['en', 'en'], ['en', 'huge']] as const) test(`a long CLI name never covers the progress actions (${locale}, ${kind})`, async ({ page }) => {
  const toolName = longNames[kind];
  const words = locale === 'en' ? { use: 'Install & update', update: 'Update native', log: 'View log', cancel: 'Cancel installation' } : { use: '安装与更新', update: '更新', log: '查看日志', cancel: '取消安装' };
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, { locale, toolName });
  await page.getByText(words.use, { exact: true }).click();
  await page.locator('[data-install-row="cli"]').getByRole('button', { name: /^(更新|Update)/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^(更新|Update)$/ }).click();
  const progress = page.locator('[data-workspace-chrome] [data-maintenance-inline]');
  await expect(progress).toBeVisible();
  await expect(progress.locator('strong')).toHaveAttribute('title', new RegExp(toolName.slice(0, 20)));
  for (const [width, density] of [[720, 'compact'], [720, 'standard'], [720, 'relaxed'], [900, 'relaxed'], [1160, 'relaxed']] as const) {
    await setDensity(page, density);
    await resize(page, width, 780);
    const where = `${width}px ${density}`;
    await expectReadable(page.locator('[data-workspace-chrome]'), where);
    for (const name of [words.log, words.cancel]) await expect(progress.getByRole('button', { name, exact: true }), where).toBeInViewport({ ratio: 1 });
    expect(await textProblems(progress.locator('strong'), { lead: 4 }), where).toEqual([]);
    // The time is whole as well.
    expect(await progress.getByText(/^\d+:\d\d$/).evaluate(node => node.scrollWidth - node.clientWidth), where).toBeLessThanOrEqual(0);
  }
});

for (const [locale, bridge] of [['zh', false], ['en', false], ['en', true]] as const) test(`the header has the version and one update entry, neither ever cut (${locale}${bridge ? ', with a bridge update' : ''})`, async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 780 });
  await setup(page, { locale, bridge });
  const status = page.locator('[data-install-status]');
  const entry = page.locator('[data-update-entry]');
  const words = locale === 'en' ? { rows: 'Install & update', one: 'Update to 2.1.314', two: /2/ } : { rows: '安装与更新', one: '更新到 2.1.314', two: '更新 2 项' };
  const update = entry.getByRole('button').first();
  await expect(update).toHaveText(bridge ? words.two : words.one);
  for (const text of ['2.1.300', '2.1.314', ...(bridge ? ['0.41.0', '0.42.3'] : [])]) {
    expect(await status.getAttribute('title')).toContain(text);
    expect(await status.getAttribute('aria-label')).toContain(text);
  }
  for (const [width, density] of [[1920, 'relaxed'], [1160, 'relaxed'], [1024, 'relaxed'], [1024, 'standard'], [800, 'relaxed'], [720, 'relaxed'], [720, 'standard'], [720, 'compact']] as const) {
    await setDensity(page, density);
    await resize(page, width, 780);
    const where = `${width}px ${density}`;
    await expectReadable(page.locator('[data-workspace-chrome]'), where);
    // The open card has the version; the line above it has the update.
    await expect(page.locator('[data-tool-id="claude_code"]').getByText('2.1.300', { exact: true }), where).toBeInViewport({ ratio: 1 });
    expect(await status.evaluate(node => node.scrollWidth - node.clientWidth), where).toBeLessThanOrEqual(0);
    // The update and the arrow that opens the rows are one entry, and there is no other.
    await expect(entry.getByRole('button'), where).toHaveCount(2);
    expect(await outOfView(page, '[data-update-entry] button'), where).toEqual([]);
    await expect(entry.getByRole('button', { name: words.rows, exact: true }), where).toBeVisible();
  }
  // One update asks at once; two are chosen in the rows, which then carry the buttons.
  await update.click();
  if (bridge) await expect(page.locator('[data-install-row="cli"]')).toBeVisible();
  else await expect(page.getByRole('dialog')).toBeVisible();
});

// ---------- An update in progress ----------

async function startUpdate(page: Page) {
  await page.getByRole('main').getByText('安装与更新', { exact: true }).click();
  await page.locator('[data-install-row="cli"]').getByRole('button', { name: '更新', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  await expect(page.locator('[data-maintenance-inline]')).toContainText('正在更新 Claude Code');
}

test('while a CLI is updated its own configurations say why they wait', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, { names: threeNames });
  const first = (await firstScreen(page)).firstCardTop;
  await startUpdate(page);
  expect((await firstScreen(page)).firstCardTop).toBe(first);
  const tops = await rowTops(page);
  const reason = '正在更新 Claude Code，完成或取消后可切换配置。';
  const note = page.locator('[data-tools-board]').getByText(reason, { exact: true });
  await expect(note).toBeInViewport({ ratio: 1 });
  const row = page.locator('[data-profile-id="p2"]');
  for (const control of [row.getByRole('button', { name: '使用', exact: true }), row.getByRole('radio')]) {
    await expect(control).toBeDisabled();
    await expect(control).toHaveAccessibleDescription(reason);
    await expect(control).toHaveAttribute('title', reason);
    // It can still be reached, and it answers.
    await control.focus();
    await expect(control).toBeFocused();
    await page.keyboard.press('Enter');
    const toast = page.locator('[data-toast-stack], [class*="toast"]').getByText(reason).first();
    await expect(toast).toBeVisible();
  }
  expect(await appliedIds(page)).toEqual([]);
  // Starting the CLI needs the files being replaced; editing, copying and deleting do not.
  const toolbar = page.locator('[data-tools-toolbar]');
  await expect(toolbar.getByRole('button', { name: '启动', exact: true })).toBeDisabled();
  await expect(toolbar.getByRole('button', { name: '启动', exact: true })).toHaveAttribute('title', '正在更新 Claude Code，完成或取消后可启动。');
  await expect(toolbar.getByRole('button', { name: '通用配置', exact: true })).toBeEnabled();
  await row.getByRole('button', { name: '备用网关 更多操作' }).click();
  for (const name of ['修改配置', '复制配置', '删除配置']) await expect(page.getByRole('menuitem', { name, exact: true })).toBeEnabled();
  await page.getByRole('menuitem', { name: '修改配置', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('正在更新 Claude Code，可以修改和保存；使用要等完成或取消后。');
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.evaluate(() => (window as any).densityHarness.finish());
  await expect(note).toHaveCount(0);
  expect(await rowTops(page)).toEqual(tops);
  await row.getByRole('button', { name: '使用', exact: true }).click();
  await expect(row.getByRole('radio')).toBeChecked();
});

for (const end of ['finish', 'cancel'] as const) test(`another CLI switches its configuration during an update, which goes on to its ${end}`, async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, { names: threeNames });
  await startUpdate(page);
  await cliItem(page, 'Codex').click();
  const row = page.locator('[data-profile-id="c2"]');
  await expect(row).toBeVisible();
  const progress = page.locator('[data-workspace-chrome] [data-maintenance-inline]');
  await expect(progress).toContainText('正在更新 Claude Code');
  await expect(page.locator('[data-tools-board]').getByText(/完成或取消后可切换配置/)).toHaveCount(0);
  await row.getByRole('button', { name: '使用', exact: true }).click();
  await expect(row.getByRole('radio')).toBeChecked();
  await expect(row.getByRole('radio')).toBeFocused();
  expect(await appliedIds(page)).toEqual(['c2']);
  // The run is untouched: still going, still cancellable, and its log is whole.
  await expect(progress).toContainText('正在更新 Claude Code');
  expect(await page.evaluate(() => (window as any).densityHarness.calls.filter((name: string) => /maintain_registered_cli|cancel_cli_maintenance/.test(name)))).toEqual(['maintain_registered_cli']);
  await expect(progress.getByRole('button', { name: '取消安装' })).toBeEnabled();
  // Only one installation runs at a time, and the rows of this CLI say so.
  await page.getByRole('main').getByText('安装与更新', { exact: true }).click();
  const cli = page.locator('[data-install-row="cli"]');
  await expect(cli.getByRole('button', { name: '更新', exact: true })).toBeDisabled();
  await expect(page.getByText('正在更新 Claude Code，完成或取消后可安装或更新其他工具。', { exact: true })).toBeVisible();
  if (end === 'finish') {
    await page.evaluate(() => (window as any).densityHarness.finish());
    await expect(progress).toContainText('Claude Code 已更新');
  } else {
    await progress.getByRole('button', { name: '取消安装' }).click();
    await expect(progress).toContainText('Claude Code 未完成');
  }
  await expect(cli.getByRole('button', { name: '更新', exact: true })).toBeEnabled();
  await expect(row.getByRole('radio')).toBeChecked();
});

test('the narrow page keeps a long CLI name, its versions and the scope readable', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 780 });
  await setup(page, { toolName: longNames.en, bridge: true });
  for (const width of [720, 780, 800]) {
    await page.setViewportSize({ width, height: 780 });
    await expect(page.locator('[data-tool-id="claude_code"]')).toBeInViewport({ ratio: 1 });
    await expect(page.locator('[data-tool-id="claude_code"]')).toHaveAttribute('title', new RegExp(`^${longNames.en}`));
    await expectReadable(page.locator('[data-workspace-chrome]'), `${width}px`);
  }
});

/** The capture fixture with every kind of resource; their names and descriptions get long. */
async function openResources(page: Page, locale: 'zh' | 'en') {
  await page.addInitScript(mock as (theme: string) => Promise<void>, 'light');
  await page.addInitScript(({ locale, tail }) => {
    localStorage.setItem('cliora:language', locale);
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    const longer = (value: any): any => Array.isArray(value) ? value.map(longer) : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, ['name', 'label', 'description', 'title', 'owner'].includes(key) && typeof item === 'string' && item ? `${item} ${tail}` : longer(item)]))
      : value;
    internals.invoke = async (command: string, args: any) => {
      const value = await invoke(command === 'set_language' ? 'get_bootstrap' : command, args);
      if (command === 'get_bootstrap' || command === 'set_language') return { ...value, preferences: { ...value.preferences, language: locale } };
      return /^(list_accounts|discover_native_logins|list_native_plugins|scan_native_plugins|preview_native_plugins|scan_native_agents|scan_native_skills|list_native_mcp|scan_native_mcp|scan_native_memory|list_native_memory|memory_|list_projects|list_usage_queries)/.test(command) ? longer(value) : value;
    };
  }, { locale, tail: longNames.en });
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name: locale === 'en' ? 'Tools' : '工具', exact: true }).click();
  await page.locator('[data-tool-id="claude_code"]').click();
  await expect(page.locator('[data-workspace-chrome] h2')).toHaveText(/^Claude Code/);
}

for (const locale of ['zh', 'en'] as const) test(`every capability tab keeps long names readable in narrow windows (${locale})`, async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await openResources(page, locale);
  const tabs = page.locator('[data-tools-taskbar]').getByRole('tab');
  await expect(tabs.first()).toBeVisible();
  const count = await tabs.count();
  const found: Record<string, string[]> = {};
  for (let index = 0; index < count; index++) {
    await tabs.nth(index).click();
    const name = (await tabs.nth(index).textContent())!;
    const panel = page.getByRole('main').getByRole('tabpanel').filter({ visible: true });
    await expect(panel.locator('[aria-busy="true"], [class*="skeleton"]').filter({ visible: true })).toHaveCount(0);
    const item = panel.getByRole('listitem').filter({ visible: true }).getByRole('button').first();
    if (index > 1 && await item.count()) await item.click();
    for (const width of [720, 900, 1160]) {
      await resize(page, width, 900);
      const problems = await textProblems(page.locator('[data-tools-page]'), { ignore: '.cm-editor, pre, code' });
      if (problems.length) found[`${name} ${width}`] = problems;
    }
  }
  expect(found).toEqual({});
});

// ---------- The same place again, by touch, mouse and keyboard ----------

const firstStates = {
  unapplied: { used: 'none', strip: 'unapplied' },
  external: { used: 'p1', fileState: 'changed', strip: 'external' },
  unconfirmed: { used: 'p1', fileState: 'unknown', strip: 'unconfirmed' },
} as const;

// Pair each input with each state and delay once. Each state is exercised before,
// just after and well after the write, including narrow and multi-column layouts.
const presses = {
  touch: [['unapplied', 720, 0], ['external', 1160, 150], ['unconfirmed', 1920, 400]],
  mouse: [['external', 720, 400], ['unconfirmed', 1920, 0], ['unapplied', 1160, 150]],
  keyboard: [['unconfirmed', 720, 150], ['unapplied', 1160, 400], ['external', 1920, 0]],
} as const;
for (const input of ['touch', 'mouse', 'keyboard'] as const) test.describe(`${input}, twice in the same place`, () => {
  test.use({ hasTouch: input === 'touch' });
  test('only the first choice is used', async ({ page }) => {
    for (const [state, width, delay] of presses[input]) {
      const { strip, ...options } = firstStates[state];
      await page.setViewportSize({ width, height: 900 });
      const where = `${state}, ${width}px, ${delay}ms`;
      await setup(page, { names: threeNames, applyMs: 100, noQuota: true, ...options });
      const live = page.locator('[data-tools-live]');
      await expect(live, where).toHaveAttribute('data-live-state', strip);
      const tops = await rowTops(page);
      const line = (await live.boundingBox())!;
      await chooseTwice(page, input, 'p2', delay);
      await expect(radio(page, 'p2'), where).toBeChecked();
      await page.waitForTimeout(200); // Longer than an apply, and no second one may follow in it.
      expect(await appliedIds(page), where).toEqual(['p2']);
      expect(await rowTops(page), where).toEqual(tops);
      await expect(page.locator('dialog[open]'), where).toHaveCount(0);
      await expect(live, where).toHaveAttribute('data-live-state', 'applied');
      await expect(live, where).toHaveText(/当前生效\s*备用网关/);
      const now = (await live.boundingBox())!;
      expect([now.y, now.height], where).toEqual([line.y, line.height]);
      await expect(radio(page, 'p2'), where).toBeFocused();
      await reenter(page);
      await expect(page.locator('[data-tools-live]')).toHaveCount(0);
      await expect.poll(async () => (await rowOrder(page))[0]).toBe('p2');
    }
  });

  test('quotas that arrive between the two presses leave the row in its place', async ({ page }) => {
    const holdApply = input !== 'mouse';
    const narrow = input !== 'keyboard';
    await page.setViewportSize(narrow ? { width: 720, height: 600 } : { width: 1160, height: 900 });
    await setup(page, { names: threeNames, holdApply, holdQuotas: true });
    const place = async () => Math.round((await page.locator('[data-profile-id="p3"]').boundingBox())!.y);
    const before = await place();
    const progress = page.locator('[data-profile-id="p2"] [role="progressbar"]').first();
    await chooseTwice(page, input, 'p3', async () => {
      await expect.poll(() => appliedIds(page)).toEqual(['p3']);
      if (!holdApply) await expect(radio(page, 'p3')).toBeChecked();
      await expect(progress).not.toBeAttached();
      await page.evaluate(() => (window as any).densityHarness.releaseQuotas());
      await expect(progress).toBeAttached();
      expect(await place()).toBe(before);
    });
    if (holdApply) await page.evaluate(() => (window as any).densityHarness.releaseApply());
    await expect(radio(page, 'p3')).toBeChecked();
    expect(await place()).toBe(before);
    expect(await appliedIds(page)).toEqual(['p3']);
  });
});

test('a state that comes up during the visit is told below the list and moves nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames });
  const live = page.locator('[data-tools-live]');
  await expect(live).toHaveCount(0);
  const tops = await rowTops(page);
  await page.evaluate(() => { (window as any).densityHarness.fileState = 'changed'; window.dispatchEvent(new Event('focus')); });
  await expect(live).toHaveAttribute('data-live-state', 'external');
  expect(await rowTops(page)).toEqual(tops);
  const last = (await page.locator('[data-profile-id]').last().boundingBox())!;
  expect((await live.boundingBox())!.y).toBeGreaterThan(last.y + last.height);
  // The next visit starts with it at the top.
  await reenter(page);
  await expect.poll(async () => (await live.boundingBox())!.y).toBeLessThan((await page.locator('[data-profile-id]').first().boundingBox())!.y);
});

test('the search stays for the visit when fewer configurations are left', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: Array.from({ length: 8 }, (_, index) => `配置 ${index + 1}`) });
  const search = page.getByLabel('搜索配置');
  await expect(search).toBeVisible();
  const tops = await rowTops(page);
  await page.evaluate(() => { (window as any).densityHarness.profiles.splice(4, 3); window.dispatchEvent(new Event('focus')); });
  await expect(page.locator('[data-profile-id]')).toHaveCount(5);
  await expect(search).toBeVisible();
  expect((await rowTops(page)).slice(0, 4)).toEqual(tops.slice(0, 4));
});

for (const [locale, widths] of Object.entries({ zh: [720, 1360], en: [1160, 1920] })) test(`the room kept for quotas is the height they really take (${locale})`, async ({ page }) => {
  const options = { names: threeNames, longQuotas: true, locale, density: 'relaxed' } as const;
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await setup(page, options);
    // Shown once at this width, the next start knows how many lines the quotas take.
    const tops = await rowTops(page);
    await setup(page, { ...options, holdQuotas: true });
    expect(await rowTops(page), `${width}px, waiting`).toEqual(tops);
    await page.evaluate(() => (window as any).densityHarness.releaseQuotas());
    await expect(page.locator('[data-profile-id="p2"] [role="progressbar"]').first()).toBeAttached();
    expect(await rowTops(page), `${width}px, read`).toEqual(tops);
  }
});

test('a reading that needs another line leaves the pressed row where it is', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await setup(page, { names: threeNames, locale: 'en' });
  await radio(page, 'p3').focus();
  await page.keyboard.press('Shift');
  const top = async () => (await page.locator('[data-profile-id="p3"]').boundingBox())!.y;
  const before = await top();
  const height = async () => (await page.locator('[data-profile-id="p1"]').boundingBox())!.height;
  const short = await height();
  // What a refresh can add: a line under a quota.
  await page.locator('[data-profile-id="p1"] [data-quota-metric]').evaluateAll(nodes => nodes.forEach((node) => { node.append(Object.assign(document.createElement('small'), { textContent: 'Runs out before the reset' })); }));
  await expect.poll(height).toBeGreaterThan(short);
  await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(1);
});

// ---------- Every way to apply waits for the update ----------

test('the editor saves but does not use during the update, and recovers with its draft', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames, editor: true });
  await startUpdate(page);
  await page.locator('[data-profile-id="p2"]').getByRole('button', { name: '备用网关', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '修改配置 · 备用网关' });
  const name = dialog.getByRole('textbox', { name: '配置名称' });
  await name.fill('改过的网关');
  const saveAndUse = dialog.getByRole('button', { name: '保存并使用', exact: true });
  const reason = /正在更新 Claude Code，可以修改和保存；使用要等完成或取消后。/;
  await expect(saveAndUse).toBeDisabled();
  await expect(saveAndUse).toHaveAccessibleDescription(reason);
  await expect(saveAndUse).toHaveAttribute('title', reason);
  await expect(dialog.getByRole('button', { name: '保存配置', exact: true })).toBeEnabled();
  await saveAndUse.click({ force: true });
  await expect(dialog.getByRole('alert').filter({ hasText: reason })).toBeVisible();
  const calls = () => page.evaluate(() => (window as any).configurationProtocol.calls.map((call: any) => call.command).filter((command: string) => /save_configuration_draft|apply_/.test(command)));
  expect(await calls()).toEqual([]);
  await page.evaluate(() => (window as any).densityHarness.finish());
  await expect(saveAndUse).toBeEnabled();
  await expect(dialog.getByRole('alert').filter({ hasText: reason })).toHaveCount(0);
  await expect(name).toHaveValue('改过的网关');
  await saveAndUse.click();
  await expect(dialog).toHaveCount(0);
  expect(await calls()).toEqual(expect.arrayContaining(['save_configuration_draft', 'apply_registered_native_profile']));
});

test('saving the files in use waits for the update and keeps the edits', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames, editor: true });
  await startUpdate(page);
  await page.getByRole('button', { name: '正在使用的文件', exact: true }).click();
  const dialog = page.getByRole('dialog').filter({ has: page.locator('[data-dialog-save]') });
  const save = dialog.locator('[data-dialog-save]');
  const reason = '正在更新 Claude Code，完成或取消后可保存正在使用的文件；你的修改会保留在这里。';
  await expect(save).toBeDisabled();
  await expect(save).toHaveAccessibleDescription(reason);
  const model = dialog.getByRole('textbox').first();
  await model.fill('edited-by-hand');
  await save.click({ force: true });
  await page.keyboard.press('ControlOrMeta+s');
  await expect(dialog.getByRole('alert').filter({ hasText: reason })).toBeVisible();
  const saves = () => page.evaluate(() => (window as any).configurationProtocol.calls.filter((call: any) => call.command === 'save_configuration_draft').length);
  expect(await saves()).toBe(0);
  await page.evaluate(() => (window as any).densityHarness.finish());
  await expect(save).toBeEnabled();
  await expect(dialog.getByRole('alert').filter({ hasText: reason })).toHaveCount(0);
  await expect(model).toHaveValue('edited-by-hand');
  await save.click();
  await expect.poll(saves).toBe(1);
});

test('saving alone still works during the update and applies nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames, editor: true });
  await startUpdate(page);
  await page.locator('[data-profile-id="p2"]').getByRole('button', { name: '备用网关', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '修改配置 · 备用网关' });
  await dialog.getByRole('textbox', { name: '配置名称' }).fill('改过的网关');
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const calls = await page.evaluate(() => (window as any).configurationProtocol.calls.map((call: any) => call.command));
  expect(calls).toContain('save_configuration_draft');
  expect(calls).not.toContain('apply_registered_native_profile');
});

test('the conflict dialog does not apply during the update', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames, applyFails: true });
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__; const invoke = internals.invoke;
    internals.invoke = async (command: string, args: any) => {
      if (command === 'compare_registered_application') return { profile: { id: args.profileId, tool: 'claude_code', version: 1 }, files: [{ role: 'settings', current: '{}', proposedText: '{"a":1}', format: 'json' }] };
      if (command === 'apply_compared_application') { (window as any).densityHarness.applied.push('compared'); return null; }
      return invoke(command, args);
    };
  });
  await page.locator('[data-profile-id="p2"]').getByRole('button', { name: '使用', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '原生文件已变化' }).or(page.locator('dialog[open]')).first();
  const use = dialog.getByRole('button', { name: '使用本次内容', exact: true });
  await expect(use).toBeEnabled();
  // The page behind a dialog cannot be clicked; the update is started from the script.
  await page.locator('[data-workspace-chrome]').getByRole('button', { name: '更新', exact: true, includeHidden: true }).first().evaluate(node => (node as HTMLElement).click());
  await page.locator('dialog[open]').last().getByRole('button', { name: '更新', exact: true }).click();
  await expect(use).toBeDisabled();
  await expect(use).toHaveAccessibleDescription('正在更新 Claude Code，完成或取消后可切换配置。');
  await use.click({ force: true });
  expect(await appliedIds(page)).toEqual(['p2']);
  await page.evaluate(() => (window as any).densityHarness.finish());
  await expect(use).toBeEnabled();
  await use.click();
  await expect.poll(() => appliedIds(page)).toEqual(['p2', 'compared']);
});

/** Loads the page again with some commands answered differently, then opens 工具. */
async function reloadWith(page: Page, answers: Record<string, unknown>) {
  await page.addInitScript(answers => {
    const internals = (window as any).__TAURI_INTERNALS__; const invoke = internals.invoke;
    internals.invoke = async (command: string, args: any) => {
      if (command === 'list_cli_adapters' && answers.accountsTab) { const value = await invoke(command, args); for (const item of value.registered) item.management = { ...item.management, accounts: true }; return value; }
      if (command in answers) { (window as any).densityHarness.calls.push(command); return structuredClone(answers[command]); }
      return invoke(command, args);
    };
  }, answers);
  await page.reload();
  await page.getByRole('navigation').getByRole('button', { name: '工具', exact: true }).click();
  await expect(page.locator('[data-profile-id="p2"]')).toBeVisible();
}

test('applying an account again waits for the update of its CLI', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames });
  const reapplyRequest = { accountId: 'a', expectedAccountVersion: 1, expectedContextId: 'ctx-a', toolId: 'claude_code', profileId: 'p1', expectedProfileVersion: 1, expectedProfileRevision: 'r0', scope: 'global', projectPath: null, expectedBindingFingerprint: 'f' };
  await reloadWith(page, {
    accountsTab: true,
    list_accounts: [{ id: 'a', toolId: 'claude_code', provider: 'anthropic', label: '工作账号', version: 1, state: 'signed_in', identity: { subject: 'demo', email: 'a@example.test', plan: 'plus', source: 'mock' }, context: { id: 'ctx-a' }, retiredContexts: [], pendingLogin: null, checkedAt: null, detail: null }],
    account_impact: { accountId: 'a', accountVersion: 1, toolId: 'claude_code', currentContextId: 'ctx-a', contexts: [{ id: 'ctx-a', kind: 'current' }], profiles: [], usageReferences: [], scopes: [{ bindingId: 'b', toolId: 'claude_code', profileId: 'p1', profileName: '主力订阅', profileVersion: 1, scope: 'global', projectPath: null, projectName: null, contextId: 'ctx-old', contextKind: 'retained', active: true, needsReapply: true, canReapply: true, reason: null, reapplyRequest }] },
  });
  await startUpdate(page);
  await page.getByRole('tab', { name: '账号', exact: true }).click();
  await page.getByText('管理与关联', { exact: true }).click();
  const again = page.getByRole('button', { name: '重新应用此范围' });
  await expect(again).toBeDisabled();
  await expect(again).toHaveAccessibleDescription('正在更新 Claude Code，完成或取消后可重新应用。');
  await page.evaluate(() => (window as any).densityHarness.finish());
  await expect(again).toBeEnabled();
});

test('reading the page again writes nothing to the header line', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 780 });
  await setup(page, { bridge: true });
  await expect(page.locator('[data-update-entry]')).toContainText('更新 2 项');
  await page.evaluate(() => {
    (window as any).headerWrites = 0;
    new MutationObserver(records => { (window as any).headerWrites += records.length; }).observe(document.querySelector('[data-install-status]')!, { attributes: true, childList: true, characterData: true, subtree: true });
  });
  const reads = () => page.evaluate(() => (window as any).densityHarness.calls.filter((name: string) => name === 'get_registered_tool_workspace').length);
  const before = await reads();
  for (let round = 1; round <= 3; round++) { await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await expect.poll(reads).toBeGreaterThanOrEqual(before + round); }
  // Deliberate: nothing may be written while the page only renders again.
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => (window as any).headerWrites)).toBe(0);
});

// ---------- The reusable text check, on the smallest pages ----------

const line = 'font: 16px/24px sans-serif; width: 200px;';
const words = 'A sentence that is clearly longer than two hundred pixels';
const readable: Record<string, string> = {
  'an ellipsis with a title': `<p title="${words}" style="${line} overflow: hidden; text-overflow: ellipsis; white-space: nowrap">${words}</p>`,
  'a clamp of two lines': `<p title="${words} ${words}" style="${line} display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden">${words} ${words}</p>`,
  'text to scroll sideways': `<div style="${line} overflow-x: auto; white-space: nowrap">${words}</div>`,
  'text to scroll down': `<div style="${line} height: 34px; overflow-y: auto">${words} ${words}</div>`,
  'a tight line height': `<p style="font: 16px/17px sans-serif; height: 17px; overflow: hidden">字高与行高接近 gy</p>`,
  'a box under its own text': `<div style="position: relative; ${line}"><span style="position: absolute; inset: 0; background: #ddd"></span><span style="position: relative">Label</span></div>`,
  'a transparent cover': `<div style="position: relative; ${line}">Label<button aria-label="Open" style="position: absolute; inset: 0; opacity: 0"></button></div>`,
  'a fade over the end': `<div style="position: relative; ${line}">Label<i style="position: absolute; inset: 0; background: linear-gradient(90deg, transparent, #fff)"></i></div>`,
  'a value in a field': `<input value="${words}" style="width: 60px">`,
};
const unreadable: Record<string, [string, RegExp]> = {
  'past the right edge of the window': [`<p style="position: absolute; left: calc(100vw - 80px); white-space: nowrap">${words}</p>`, /window/],
  'before the left edge of the window': [`<p style="position: absolute; left: -40px; white-space: nowrap">${words}</p>`, /start not visible/],
  'a second line cut off': [`<p style="${line} height: 24px; overflow: hidden">${words}</p>`, /lines are cut/],
  'half of the second line': [`<p style="${line} height: 36px; overflow: hidden">${words}</p>`, /partly/],
  'half of its only line': [`<p style="${line} height: 12px; overflow: hidden">Label</p>`, /partly/],
  'under a plain opaque box': [`<div style="position: relative; ${line}">Label<i style="position: absolute; inset: 0; background: #fff"></i></div>`, /covered/],
  'under an opaque gradient': [`<div style="position: relative; ${line}">Label<i style="position: absolute; inset: 0; background: linear-gradient(90deg, #eee, rgb(255 255 255))"></i></div>`, /covered/],
  'under an image': [`<div style="position: relative; ${line}">Label<img alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" style="position: absolute; inset: 0; width: 200px; height: 24px"></div>`, /covered/],
  'under a background picture': [`<div style="position: relative; ${line}">Label<i style="position: absolute; inset: 0; background: url(&quot;data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E&quot;)"></i></div>`, /covered/],
  'cut without an ellipsis': [`<p style="${line} overflow: hidden; white-space: nowrap">${words}</p>`, /without an ellipsis/],
  'centred and cut at both ends': [`<p style="${line} display: flex; justify-content: center; overflow: hidden; white-space: nowrap">${words}</p>`, /start not visible/],
};
// These keep the check of this and five other specs from going blind.
test('the text check accepts what can be read and names what cannot', async ({ page }) => {
  for (const [name, body] of Object.entries(readable)) {
    await page.setContent(`<!doctype html><body>${body}</body>`);
    expect(await textProblems(page.locator('body')), name).toEqual([]);
  }
  for (const [name, [body, problem]] of Object.entries(unreadable)) {
    await page.setContent(`<!doctype html><body>${body}</body>`);
    expect((await textProblems(page.locator('body'))).join('\n'), name).toMatch(problem);
  }
});

test('the home page does not apply during the update either', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await setup(page, { names: threeNames });
  await reloadWith(page, {
    list_projects: [{ id: 'demo', name: '示例项目', path: '/work/demo', available: true, preferredTool: 'claude_code', lastOpened: 1, modelOverrides: {}, selectedProfiles: { claude_code: 'p2' }, appliedProfiles: {} }],
  });
  await startUpdate(page);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  const reason = '正在更新 Claude Code，完成或取消后可切换配置。';
  const tools = page.getByLabel('受管理工具');
  const other = tools.getByRole('button', { name: '切换Claude Code的配置' });
  await expect(other).toBeDisabled();
  await expect(other).toHaveAttribute('title', new RegExp(reason));
  // Another CLI is not held up.
  await expect(tools.getByRole('button', { name: '切换Codex的配置' })).toBeEnabled();
  const project = page.locator('[data-tone="pending"]').getByRole('button');
  await expect(project).toBeDisabled();
  await expect(project).toHaveAttribute('title', reason);
  await page.evaluate(() => (window as any).densityHarness.finish());
  await expect(other).toBeEnabled();
  await expect(project).toBeEnabled();
  expect(await appliedIds(page)).toEqual([]);
  await chooseProfile(tools, '切换Claude Code的配置', '备用网关');
  await expect.poll(() => appliedIds(page)).toEqual(['p2']);
});

test('a comparison that is already open on the home page waits for the update as well', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await setup(page, { names: threeNames });
  await page.getByRole('main').getByText('安装与更新', { exact: true }).click();
  await page.evaluate(() => {
    const app = window as any;
    const invoke = app.__TAURI_INTERNALS__.invoke;
    app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'apply_registered_native_profile') throw { code: 'native_takeover_required', message: '原生文件已有不同的字段值：settings$.model；请确认接管' };
      if (command === 'compare_registered_application') return { profile: { id: args.profileId, tool: 'claude_code', name: '备用网关', version: 1 }, common: null, files: [{ role: 'settings', format: 'json', current: '{"model":"a"}', proposed: { model: 'b' }, proposedText: '{"model":"b"}' }] };
      if (command === 'apply_compared_application') { app.densityHarness.applied.push('compared'); return { transactionId: 'apply', changedFiles: [], status: 'written_for_next_session' }; }
      return invoke(command, args);
    };
  });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await chooseProfile(page.getByLabel('受管理工具'), '切换Claude Code的配置', '备用网关');
  const dialog = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: '保留当前文件' }) });
  const use = dialog.locator('.file-conflict-actions button').last();
  await expect(use).toBeEnabled();
  // The 工具 page stays mounted behind this one; its update may start while the comparison is open.
  await page.locator('[data-install-row="cli"]').getByRole('button', { name: '更新', exact: true, includeHidden: true }).evaluate(node => (node as HTMLElement).click());
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  const reason = '正在更新 Claude Code，完成或取消后可切换配置。';
  await expect(use).toBeDisabled();
  await expect(use).toHaveAccessibleDescription(reason);
  await expect(dialog.getByText(reason, { exact: true })).toBeVisible();
  await page.evaluate(() => (window as any).densityHarness.finish());
  await expect(use).toBeEnabled();
  expect(await appliedIds(page)).toEqual([]);
  await use.click();
  await expect.poll(() => appliedIds(page)).toEqual(['compared']);
});

// ---------- The room that holds a pressed row in place ----------

/** Content above the rows, as tall as a message or a late reading would be. */
const above = (page: Page, height: number) => page.evaluate((height) => new Promise<void>((resolve) => {
  const list = document.querySelector('[data-profile-id]')!.closest<HTMLElement>('[role="list"]')!;
  let extra = document.querySelector<HTMLElement>('[data-extra]');
  if (!extra) { extra = document.createElement('div'); extra.dataset.extra = ''; list.prepend(extra); }
  extra.style.height = `${height}px`;
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
}), height);
const held = (page: Page) => page.evaluate(() => {
  const board = document.querySelector<HTMLElement>('[data-tools-board]')!;
  return { row: Math.round(document.querySelector('[data-profile-id="p2"]')!.getBoundingClientRect().top), above: parseFloat(board.style.paddingTop) || 0, below: parseFloat(board.style.marginBottom) || 0, scroll: Math.round(document.getElementById('main')!.scrollTop) };
});
/** A key on the row counts as a press and changes nothing else. */
const pressRow = async (page: Page) => { await radio(page, 'p2').focus(); await page.keyboard.press('Shift'); };

test('the room after the list goes away as soon as nothing needs it, and never under repeated presses', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames });
  await above(page, 0);
  await pressRow(page);
  const start = await held(page);
  expect(start).toMatchObject({ above: 0, below: 0, scroll: 0 });
  await above(page, 90);
  const grown = await held(page);
  expect(grown).toMatchObject({ row: start.row, scroll: 90 });
  expect(grown.below).toBeGreaterThan(0);
  // Longer than the quiet time in all, but never without a press for that long.
  for (let press = 0; press < 6; press++) {
    await page.waitForTimeout(400); // Deliberate: the interval between presses is what is tested.
    await page.keyboard.press('Shift');
    expect((await held(page)).row).toBe(start.row);
  }
  // What had grown goes: so does the room, in the same step, and the row stays.
  await above(page, 0);
  expect(await held(page)).toEqual(start);
  // Scrolling back takes the room out of sight, where it is dropped.
  await above(page, 90);
  await page.evaluate(() => { document.getElementById('main')!.scrollTop = 0; });
  await expect.poll(async () => (await held(page)).below).toBe(0);
  expect((await held(page)).row).toBe(start.row + 90);
  // Left alone, nothing moves: a row that moved on its own could be pressed by mistake. A press
  // elsewhere, here the blank part of the page, closes the rest.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.keyboard.press('Shift');
  await above(page, 0);
  await pressRow(page);
  await above(page, 90);
  const kept = await held(page);
  expect(kept.below).toBeGreaterThan(0);
  await page.waitForTimeout(1800); // Deliberate: longer than the quiet time, and nothing may move in it.
  expect(await held(page)).toEqual(kept);
  await page.locator('h1, h2').filter({ visible: true }).first().click();
  await expect.poll(() => held(page)).toEqual({ row: start.row + 90, above: 0, below: 0, scroll: 0 });
});

test('the room before the list is used up by what grows there and closes when the presses stop', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 900 });
  await setup(page, { names: threeNames });
  await above(page, 0);
  const natural = (await held(page)).row;
  await above(page, 90);
  await pressRow(page);
  const start = await held(page);
  expect(start.row).toBe(natural + 90);
  await above(page, 0);
  expect(await held(page)).toEqual({ ...start, above: 90 });
  await above(page, 50);
  expect(await held(page)).toEqual({ ...start, above: 40 });
  await above(page, 90);
  expect(await held(page)).toEqual(start);
  await above(page, 0);
  const kept = await held(page);
  expect(kept).toEqual({ ...start, above: 90 });
  await page.waitForTimeout(1800); // Deliberate: longer than the quiet time, and nothing may move in it.
  expect(await held(page)).toEqual(kept);
  await page.locator('h1, h2').filter({ visible: true }).first().click();
  await expect.poll(() => held(page)).toEqual({ row: natural, above: 0, below: 0, scroll: 0 });
});

test('the room waits for the apply and for what comes late, then for the next scroll', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 900 });
  await setup(page, { names: threeNames, applyMs: 2200, noQuota: true });
  await above(page, 0);
  await page.locator('[data-profile-id="p2"]').getByRole('button', { name: '使用', exact: true }).click();
  await above(page, 200);
  const start = await held(page);
  expect(start.below).toBeGreaterThan(0);
  // The apply takes longer than the quiet time.
  await page.waitForTimeout(1800); // Deliberate: nothing may move in it.
  expect(await held(page)).toEqual(start);
  expect(await appliedIds(page)).toEqual(['p2']);
  await expect(radio(page, 'p2')).toBeChecked({ timeout: 5000 });
  // More comes after the quiet time: the row stays, and the time starts over.
  await page.waitForTimeout(1800); // Deliberate: as above.
  await above(page, 260);
  const later = await held(page);
  expect(later.row).toBe(start.row);
  await page.waitForTimeout(1800); // Deliberate: as above.
  expect(await held(page)).toEqual(later);
  // The next scroll is the user's own movement, so the rest of the room goes with it.
  await page.locator('[data-profile-id="p2"]').hover();
  await page.mouse.wheel(0, -20);
  await expect.poll(async () => { const now = await held(page); return [now.above, now.below]; }).toEqual([0, 0]);
});

test('a page that is scrolled and rendered again at once stays where it was scrolled to', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 420 });
  await setup(page, { names: Array.from({ length: 8 }, (_, index) => `配置 ${index + 1}`) });
  await pressRow(page);
  const places = await page.evaluate(async () => {
    const main = document.getElementById('main')!;
    const seen: Array<[number, number]> = [];
    for (let turn = 0; turn < 12; turn++) {
      const to = turn % 2 ? 40 : 120;
      main.scrollTop = to;
      // The page reads its configurations again; the render comes before the scroll event does.
      window.dispatchEvent(new Event('focus'));
      await new Promise((resolve) => setTimeout(resolve, 120));
      seen.push([to, Math.round(main.scrollTop)]);
    }
    return seen;
  });
  expect(places.filter(([to, at]) => to !== at)).toEqual([]);
});

// ---------- The page as a whole: cards, one line of tabs, rows, and what stands below them ----------

test('the page has no second sidebar, and a short list leaves no empty panel', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page);
  await expect(page.locator('[data-tools-overview]')).toHaveCount(0);
  const places = await page.evaluate(() => {
    const box = (selector: string) => { const { left, right, top, bottom } = document.querySelector(selector)!.getBoundingClientRect(); return { left: Math.round(left), right: Math.round(right), top, bottom }; };
    return { cards: box('[data-tool-list]'), bar: box('[data-tools-taskbar]'), tools: box('[data-tools-toolbar]'), board: box('[data-tools-board]'), last: box('[data-profile-id="p2"]') };
  });
  // Cards, tabs and rows share both edges and follow each other.
  for (const part of [places.bar, places.board]) expect(part.left).toBe(places.cards.left);
  for (const part of [places.tools, places.board]) expect(Math.abs(part.right - places.cards.right)).toBeLessThanOrEqual(1);
  expect(places.bar.top).toBeGreaterThanOrEqual(places.cards.bottom);
  expect(places.board.top).toBeGreaterThanOrEqual(places.bar.bottom);
  expect(places.board.bottom - places.last.bottom).toBeLessThanOrEqual(8);
});

test('the native files entry lives in the toolbar and narrow menu, without redundant overview cards or idle dots', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, { editor: true, latest: '2.1.300' });
  await expect(page.locator('[data-tools-overview]')).toHaveCount(0);
  // Idle installed CLI cards stay silent without a permanent status dot.
  await expect(page.locator('[data-tool-id="claude_code"][data-state="current"]')).toBeVisible();
  await expect(page.locator('[data-tool-id="claude_code"] i')).toHaveCount(0);
  // Ordinary active rows without version mismatch omit the redundant version-history toggle.
  await expect(page.locator('[data-profile-id="p1"] [class*="profileDetails"]')).toHaveCount(0);
  // Wide viewports offer the native file directly in the toolbar.
  await page.locator('[data-tools-toolbar]').getByRole('button', { name: '正在使用的文件', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '修改正在使用的文件' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  // Narrow viewports fold the native file into the toolbar More menu.
  await resize(page, 720, 780);
  await page.locator('[data-tools-toolbar]').getByRole('button', { name: '更多配置操作' }).click();
  await page.getByRole('menuitem', { name: '正在使用的文件', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '修改正在使用的文件' })).toBeVisible();
});

test('wrapped maintenance progress keeps header controls right-aligned above the CLI list', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 780 });
  await setup(page);
  await expect(page.locator('[data-tools-page][data-list]')).toBeVisible();
  await page.locator('[data-workspace-chrome]').getByRole('button', { name: '更新到 2.1.314' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  const progress = page.locator('[data-workspace-chrome] [data-maintenance-inline]');
  await expect(progress).toBeVisible();

  const headerLayout = () => page.evaluate(() => {
    const head = document.querySelector('[data-tools-chrome-head]')!.getBoundingClientRect();
    const title = document.querySelector('[data-tools-chrome-head] h1')!.getBoundingClientRect();
    const entry = document.querySelector('[data-tools-chrome-head] [data-update-entry]')!.getBoundingClientRect();
    const manage = document.querySelector('[data-tools-chrome-head] [class*="manage"]')?.getBoundingClientRect() ?? null;
    const bar = document.querySelector('[data-tools-chrome-head] [data-maintenance-inline]')!.getBoundingClientRect();
    const rightEdge = manage ? manage.right : entry.right;
    return {
      headRight: Math.round(head.right),
      rightEdge: Math.round(rightEdge),
      gapFromTitle: Math.round(entry.left - title.right),
      barBelowTitle: bar.top >= title.bottom - 1,
      entryOnFirstLine: Math.abs(entry.top - title.top) <= 8,
    };
  });

  // Narrow container wraps running progress to the second line; header controls stay right-aligned.
  for (const width of [900, 720]) {
    await resize(page, width, 780);
    const metrics = await headerLayout();
    expect(metrics.barBelowTitle, `running ${width}px`).toBe(true);
    expect(metrics.entryOnFirstLine, `running ${width}px`).toBe(true);
    expect(Math.abs(metrics.headRight - metrics.rightEdge), `running ${width}px`).toBeLessThanOrEqual(2);
    expect(metrics.gapFromTitle, `running ${width}px`).toBeGreaterThan(80);
  }

  // Error phase wraps progress even on wide containers; header controls still stay right-aligned.
  await page.evaluate(() => (window as any).densityHarness.fail());
  await expect(progress).toHaveAttribute('data-phase', 'error');
  for (const width of [1360, 720]) {
    await resize(page, width, 780);
    const metrics = await headerLayout();
    expect(metrics.barBelowTitle, `error ${width}px`).toBe(true);
    expect(metrics.entryOnFirstLine, `error ${width}px`).toBe(true);
    expect(Math.abs(metrics.headRight - metrics.rightEdge), `error ${width}px`).toBeLessThanOrEqual(2);
    expect(metrics.gapFromTitle, `error ${width}px`).toBeGreaterThan(80);
  }
});

for (const locale of ['zh', 'en'] as const) test(`refreshing quota controls never overlap outdated or reset notes (${locale})`, async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, { locale, ageMinutes: 600 });
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    const refreshing = new Set<string>();
    internals.invoke = async (command: string, args: any) => {
      if (command === 'refresh_usage_query') { refreshing.add(args.id); return null; }
      if (command === 'cancel_usage_refresh') { refreshing.delete(args.id); return null; }
      const value = await invoke(command, args);
      if (command === 'list_usage_cache' && Array.isArray(value)) {
        return value.map((entry: any) => ({ ...entry, refreshing: refreshing.has(entry.queryId) }));
      }
      return value;
    };
  });
  const row = page.locator('[data-profile-id="p1"]');
  const refreshLabel = locale === 'en' ? 'Refresh quota' : '刷新额度';
  const refreshingLabel = locale === 'en' ? 'Refreshing' : '刷新中';
  const stopLabel = locale === 'en' ? 'Stop' : '停止刷新';
  await row.hover();
  await row.getByRole('button', { name: refreshLabel, exact: true }).click();
  await expect(row.getByText(refreshingLabel, { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: stopLabel, exact: true })).toBeVisible();
  for (const width of [720, 940, 1160, 1440, 1920]) {
    await resize(page, width, 780);
    const where = `${locale} ${width}px`;
    const overlap = await row.evaluate((node) => {
      const summary = node.querySelector<HTMLElement>('[data-quota-summary]')!.getBoundingClientRect();
      const actions = node.querySelector<HTMLElement>('[class*="refreshActions"]')!.getBoundingClientRect();
      const horizontalOverlap = summary.left < actions.right - 1 && actions.left < summary.right - 1;
      const verticalOverlap = summary.top < actions.bottom - 1 && actions.top < summary.bottom - 1;
      return horizontalOverlap && verticalOverlap;
    });
    expect(overlap, where).toBe(false);
    await expectReadable(row, where);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), where).toBeLessThanOrEqual(0);
  }
  await row.getByRole('button', { name: stopLabel, exact: true }).click();
  await expect(row.getByText(refreshingLabel, { exact: true })).toHaveCount(0);
});

test('what a row shows under the pointer is reached by keyboard, and one row changes nothing of another', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, { names: threeNames });
  const row = page.locator('[data-profile-id="p2"]');
  const use = row.getByRole('button', { name: '使用', exact: true });
  const shown = () => use.evaluate(node => Number(getComputedStyle(node).opacity));
  await page.mouse.move(2, 2);
  await expect.poll(shown).toBe(0);
  const tops = await rowTops(page);
  await use.focus();
  await expect.poll(shown).toBe(1);
  expect(await rowTops(page)).toEqual(tops);
  await page.keyboard.press('Enter');
  await expect.poll(() => appliedIds(page)).toEqual(['p2']);
  // The menu of the row has the same action.
  await page.locator('[data-profile-id="p3"]').getByRole('button', { name: /更多操作$/ }).click();
  await page.getByRole('menuitem', { name: '使用', exact: true }).click();
  await expect.poll(() => appliedIds(page)).toEqual(['p2', 'p3']);
});

test('the parts of the tools page never overlap at any width', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 780 });
  for (const locale of ['zh', 'en']) {
    await setup(page, { locale, names: threeNames, ageMinutes: 600 });
    for (const width of [720, 800, 960, 1080, 1160, 1440, 2560]) {
      await resize(page, width, 780);
      const problems = await page.evaluate(() => {
        const wrong: string[] = [];
        const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
        const apart = (name: string, nodes: Element[]) => { const boxes = nodes.map(node => node.getBoundingClientRect()).filter(box => box.width > 1 && box.height > 1); boxes.forEach((a, index) => boxes.slice(index + 1).forEach((b) => { if (hit(a, b)) wrong.push(`${name}: ${Math.round(a.left)},${Math.round(a.top)} and ${Math.round(b.left)},${Math.round(b.top)}`); })); };
        apart('page', ['[data-tools-chrome-head]', '[data-tool-list]', '[data-tools-taskbar]', '[data-tools-toolbar]', '[data-tools-board]'].map(selector => document.querySelector(selector)!));
        apart('cards', [...document.querySelectorAll('[data-tool-id]')]);
        for (const row of document.querySelectorAll('[data-profile-id]')) apart(`row ${(row as HTMLElement).dataset.profileId}`, [row.querySelector('[class*="profileTitle"]')!, row.querySelector('[data-quota-summary]')!, ...row.querySelectorAll('[data-tools-row-actions]')].filter(Boolean));
        if (document.documentElement.scrollWidth > innerWidth) wrong.push('scrolls sideways');
        return wrong;
      });
      expect(problems, `${locale} ${width}px`).toEqual([]);
    }
  }
});
