import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { expectReadable } from './text-fit';
import { installConfigurationProtocol } from './configuration-workspace-fixture';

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
  queryCount?: number;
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
    const ids = Array.from({ length: options.queryCount ?? 2 }, (_, index) => 'p' + (index + 1));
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
          if (command === 'list_cli_adapters') return { registered: ['claude_code', 'codex'].map(id => ({ id, name: id === 'codex' ? 'Codex' : claudeName, history: { state: 'available', reason: '' }, ...(options.bridge && id === 'claude_code' ? { acp: { state: 'supported', entry: { executable: 'claude-acp', dependency: { name: '@example/claude-acp', executable: 'claude-acp', installer: 'npm', installHint: 'npm install -g @example/claude-acp', helpUrl: null, obsoletePackage: null } } } } : {}), interfaceFormats: ['anthropic_messages'], management: { accounts: true, mcp: true, skills: true, agents: true, plugins: true, projectPlugins: true, memoryReason: '记忆目录尚未扫描' } })), managedIds: ['claude_code', 'codex'], preservedUnknown: [] };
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
/** Accessible names of the buttons and tabs inside `target` that are not completely in the window. */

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

// The navigation is a sidebar from 761px on, so 780px leaves the bar less room than 720px.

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
  await expect(row.getByRole('alert')).toHaveText(/^站点返回 503 · 上次读数 \d/);
  // The last good reading is recent, so it is not called outdated.
  await expect(row.getByText(/已过期/)).toHaveCount(0);
  expect(await look()).toEqual(fresh);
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
  // The raw file is kept in the configuration toolbar More menu instead of a redundant card below the rows.
  await expect(page.locator('[data-tools-overview]')).toHaveCount(0);
  await expect(group.getByText('正在使用的文件')).toHaveCount(0);
  await page.locator('[data-tools-toolbar]').getByRole('button', { name: '更多配置操作' }).click();
  await page.getByRole('menuitem', { name: '正在使用的文件', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '修改正在使用的文件' })).toBeVisible();
});

const foldSidebar = async (page: Page, folded: boolean) => {
  if (folded) await page.keyboard.press('ControlOrMeta+\\');
  await expect(page.locator('.shell')).toHaveAttribute('data-sidebar-collapsed', String(folded));
};
test('both visible and spoken quota percentages are the remaining amount, with columns aligned across plans', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 930 });
  await setup(page);
  const hours = page.locator('[data-quota-metric="hour"] [role="progressbar"]');
  await expect(hours.first()).toHaveAccessibleName(/剩余比例/);
  await expect(hours.first()).toHaveAttribute('aria-valuenow', '38');
  await expect(hours.nth(1)).toHaveAttribute('aria-valuenow', '69');
  for (const width of [1600, 1160, 761, 720]) {
    await resize(page, width, 780);
    const [first, second] = await hours.evaluateAll(all => all.map(bar => {
      const { x, width } = bar.getBoundingClientRect();
      const ratio = Math.round(bar.firstElementChild!.getBoundingClientRect().width / width * 100);
      return { x, width, ratio };
    }));
    expect(first.x).toBeCloseTo(second.x, 0);
    expect(first.width).toBeCloseTo(second.width, 0);
    expect(first.width).toBeGreaterThanOrEqual(width === 1600 ? 152 : 40);
    expect(first.ratio).toBe(38);
    expect(second.ratio).toBe(69);
  }
});

test('long profile names and plan limits leave room for the actions and stay readable when folded', async ({ page }) => {
  await page.setViewportSize({ width: 1382, height: 880 });
  const name = 'Technical documentation and international launch preparation for the next quarter';
  await setup(page, { names: [name, 'Backup'], locale: 'en', density: 'relaxed', longQuotas: true });
  const row = page.locator('[data-profile-id="p1"]');
  for (const width of [1382, 1920, 1256, 1212, 1124, 780, 761, 720]) {
    await resize(page, width, 780);
    await row.hover();
    await expectReadable(row, `${width}px`);
    const label = row.getByRole('button', { name, exact: true });
    expect((await label.boundingBox())!.width).toBeGreaterThanOrEqual(140);
    expect(await page.locator('[data-tools-taskbar] [role="tablist"]').evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect((await row.getByRole('radio').boundingBox())!.width).toBeGreaterThanOrEqual(30);
  }
});

test('the quota menu can stop a running refresh and the next request can recover from a command failure', async ({ page }) => {
  await setup(page);
  const row = page.locator('[data-profile-id="p1"]');
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const invoke = bridge.invoke;
    let running = false;
    let fail = true;
    bridge.invoke = async (command: string, args: any) => {
      if (command === 'refresh_usage_query') {
        if (fail) { fail = false; throw { message: '队列已满' }; }
        running = true;
      }
      if (command === 'cancel_usage_refresh') running = false;
      const value = await invoke(command, args);
      if (command === 'list_usage_cache') value[0].refreshing = running;
      return value;
    };
  });
  await row.getByRole('button', { name: '主力订阅 更多操作' }).click();
  await page.getByRole('menuitem', { name: '刷新额度' }).click();
  await expect(row.getByRole('alert')).toHaveText('队列已满');
  await row.getByRole('button', { name: '刷新额度' }).click();
  await expect(row.getByRole('alert')).toHaveCount(0);
  await expect(row.getByRole('button', { name: '停止刷新' })).toBeVisible();
  await row.getByRole('button', { name: '主力订阅 更多操作' }).click();
  await page.getByRole('menuitem', { name: '停止刷新' }).click();
  await expect(row.getByRole('button', { name: '刷新额度' })).toBeEnabled();
  await expect(row.getByText('刷新中')).toHaveCount(0);
});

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

test('the native files entry lives in the toolbar More menu across widths, without redundant overview cards or idle dots', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await setup(page, { editor: true, latest: '2.1.300' });
  await expect(page.locator('[data-tools-overview]')).toHaveCount(0);
  // Idle installed CLI cards stay silent without a permanent status dot.
  await expect(page.locator('[data-tool-id="claude_code"][data-state="current"]')).toBeVisible();
  await expect(page.locator('[data-tool-id="claude_code"] i')).toHaveCount(0);
  // Ordinary active rows without version mismatch omit the redundant version-history toggle.
  await expect(page.locator('[data-profile-id="p1"] [class*="profileDetails"]')).toHaveCount(0);
  // Both wide and narrow viewports keep the native file entry inside the toolbar More menu.
  await expect(page.locator('[data-tools-toolbar]').getByRole('button', { name: '正在使用的文件', exact: true })).toHaveCount(0);
  await page.locator('[data-tools-toolbar]').getByRole('button', { name: '更多配置操作' }).click();
  await page.getByRole('menuitem', { name: '正在使用的文件', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '修改正在使用的文件' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await resize(page, 720, 780);
  await page.locator('[data-tools-toolbar]').getByRole('button', { name: '更多配置操作' }).click();
  await page.getByRole('menuitem', { name: '正在使用的文件', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '修改正在使用的文件' })).toBeVisible();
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

test('the parts of the tools page never overlap at any width', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 780 });
  for (const locale of ['zh', 'en']) {
    await setup(page, { locale, names: ['主力订阅', '备用网关', '项目网关', '实验网关'], ageMinutes: 600 });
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

test('a profile search spans the name, model and host, and Enter edits without applying', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  const names = ['主力订阅', '备用网关', '项目网关', '文档核验', '实验网关', '夜间', '快速查询', '代码审查'];
  await setup(page, { names, models: ['worker-A', 'worker-B', 'worker-A'], host: 'https://relay.example.test/private-endpoint?region=unreachable', editor: true, failed: true });
  const search = page.getByRole('searchbox', { name: '搜索配置' });
  const rows = page.locator('[data-profile-id]');
  const quota = page.getByRole('button', { name: /^有额度/ });
  const review = page.getByRole('button', { name: /^需留意/ });
  await expect(rows).toHaveCount(8);
  await quota.click();
  await expect(rows).toHaveCount(2);
  await search.fill('项目');
  await expect(rows).toHaveCount(0);
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(rows).toHaveCount(8);
  await review.click();
  await expect(rows).toHaveCount(2);
  await search.focus();
  await search.press('Escape');
  await expect(review).toHaveAttribute('aria-pressed', 'false');
  await search.fill('网关');
  await search.press('ArrowDown');
  await expect(page.locator('[data-profile-name]').first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('[data-profile-name]').nth(1)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).toBeFocused();
  await search.fill('private-endpoint');
  await expect(rows).toHaveCount(0);
  await search.fill('项目 worker-a relay');
  await expect(rows).toHaveCount(1);
  await expect(rows.locator('mark')).toHaveText(['项目', 'worker-A', 'relay']);
  await expect(rows).not.toContainText('private-endpoint');
  await expect(rows).not.toContainText('unreachable');
  await search.press('Enter');
  await expect(page.getByRole('dialog', { name: '修改配置 · 项目网关' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(search).toHaveValue('项目 worker-a relay');
  expect(await page.evaluate(() => (window as any).densityHarness.applied)).toEqual([]);
});

test('a failed quota list shows one retry regardless of the number of profiles', async ({ page }) => {
  await setup(page, { names: ['主力订阅', '备用网关', '项目网关'] });
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const invoke = bridge.invoke;
    let fail = true;
    bridge.invoke = (command: string, args: any) => {
      if (command === 'list_usage_queries' && fail) {
        fail = false;
        return Promise.reject({ message: '额度数据未就绪' });
      }
      return invoke(command, args);
    };
  });
  const row = page.locator('[data-profile-id="p1"]');
  await row.hover();
  await row.getByRole('button', { name: '刷新额度' }).click();
  const failure = page.locator('[data-tools-board] .status-banner').filter({ hasText: '额度数据未就绪' });
  await expect(failure).toHaveCount(1);
  await expect(page.locator('[data-profile-id] [role="alert"]')).toHaveCount(0);
  await failure.getByRole('button').click();
  await expect(failure).toHaveCount(0);
  await expect(row.locator('[role="progressbar"]')).toHaveCount(2);
});

test('profiles without quotas keep the whole More button at the switch to inline quotas', async ({ page }) => {
  await page.setViewportSize({ width: 1124, height: 780 });
  await setup(page, { names: ['主力订阅', '备用网关', '无需套餐的本地配置'] });
  const row = page.locator('[data-profile-id="p3"]');
  for (const folded of [false, true]) {
    await foldSidebar(page, folded);
    for (const width of folded ? [939, 940, 941, 960] : [1123, 1124, 1128, 1160]) {
      await resize(page, width, 780);
      await row.hover();
      const edge = await row.evaluate(node => {
        const actions = node.querySelector('[data-tools-row-actions]')!.getBoundingClientRect();
        return actions.right - node.getBoundingClientRect().right;
      });
      expect(edge, `${width}px`).toBeLessThanOrEqual(0);
      await expectReadable(row, `${width}px`);
    }
  }
});
test('bulk quota refresh holds three native slots, reports one failure and still reaches the last query', async ({ page }) => {
  await setup(page, { queryCount: 7 });
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const invoke = bridge.invoke;
    const stats = { active: 0, peak: 0, attempted: [] as string[], waited: 0 };
    const gate = Promise.withResolvers<void>();
    Object.assign(window, { quotaRefresh: stats, releaseQuotaRefresh: gate.resolve });
    bridge.invoke = async (cmd: string, args: { id: string; waitForCompletion?: boolean }) => {
      if (cmd === 'refresh_history') return [];
      if (cmd !== 'refresh_usage_query') return invoke(cmd, args);
      stats.peak = Math.max(stats.peak, ++stats.active);
      stats.attempted.push(args.id);
      if (args.waitForCompletion) stats.waited++;
      try {
        await gate.promise;
        if (args.id === 'q-p2') throw new Error('busy');
      } finally {
        stats.active--;
      }
    };
  });
  // The tools page links to the full view, where all quotas are refreshed together.
  await page.getByRole('button', { name: '全部额度' }).click();
  const overview = page.locator('[data-quota-overview]');
  await overview.getByRole('button', { name: '刷新全部' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).quotaRefresh.active)).toBe(3);
  await page.evaluate(() => (window as any).releaseQuotaRefresh());
  await expect(overview).toContainText('1 项未能启动刷新');
  const result = await page.evaluate(() => (window as any).quotaRefresh);
  expect(result.peak).toBe(3);
  expect(result.waited).toBe(7);
  expect(result.attempted).toEqual(['q-p1', 'q-p2', 'q-p3', 'q-p4', 'q-p5', 'q-p6', 'q-p7']);
});
