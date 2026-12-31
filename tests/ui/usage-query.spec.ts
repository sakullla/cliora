import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import type { AccountCapability, AuthAccount } from '../../src/types/accounts';

async function setup(page: Page, automatic = false) {
  await page.addInitScript((automatic) => {
    const config = { schemaVersion: 1, label: '测试套餐', site: 'https://quota.example', identity: { profileId: 'p1', accountId: null, contextId: null, subject: 'plan', subjectId: null }, program: { kind: 'builtin', provider: 'glm', templateVersion: 1 }, parameters: { region: 'cn' }, targets: [{ origin: 'https://quota.example', allowPrivateNetwork: false }], enabled: true, refreshIntervalSeconds: 0 };
    const officialConfig = { ...config, label: 'Codex 官方订阅', site: 'https://chatgpt.com', program: { kind: 'official', tool: 'codex', adapterVersion: 1 }, parameters: {}, targets: [] };
    const metric = { id: 'hour', label: '五小时套餐', subject: 'plan', subjectId: null, unit: { kind: 'requests' }, used: 125, remaining: -25, total: 100, sourcePercent: null, unlimited: false, expiresAt: '2028-01-01T00:00:00Z', neverExpires: false, window: { durationSeconds: 18000, resetsAt: '2020-01-01T00:00:00Z', recovery: 'rolling' }, missingReason: null };
    const result = { schemaVersion: 1, status: 'success', metrics: [metric, { ...metric, id: 'missing', label: '未知余额', unit: { kind: 'credits' }, used: null, remaining: null, total: null, window: null, expiresAt: null, missingReason: '无账户权限' }, { ...metric, id: 'unlimited', label: '无限 Key', used: 0, remaining: null, total: null, unlimited: true, window: null, expiresAt: null, neverExpires: true }], errors: [] };
    const harness = {
      calls: [] as Array<{ command: string; args: any }>,
      queries: [{ id: 'q1', version: 1, generation: 1, config, credentials: [{ name: 'api_key', secretRef: 'hidden', revision: 1, allowedOrigins: ['https://quota.example'] }] }],
      cache: [{ queryId: 'q1', generation: 1, success: { execution: { kind: 'saved', queryId: 'q1', generation: 1, identity: config.identity }, source: 'builtin:glm:1', attemptedAt: '2026-01-01T00:00:00Z', measuredAt: '2026-01-01T00:00:00Z', result }, attemptedAt: '2026-01-01T00:00:00Z', errors: [] as any[], nextAllowedAt: 0, nextAutoAt: 0, failures: 0, authPaused: false, refreshing: false }],
      holdReserve: false, holdTest: false, releaseReserve: null as null | (() => void), releaseTest: null as null | (() => void), testCount: 0,
      holdSave: false, releaseSave: null as null | (() => void), saveError: '', accountsFailed: false,
      samples: [] as any[],
    };
    if (automatic) {
      harness.queries[0].config.program = { kind: 'profile_builtin', provider: 'glm', templateVersion: 1, profileVersion: 1 } as any;
      harness.queries[0].credentials = [];
      harness.cache = [];
    }
    Object.assign(window, { quotaHarness: harness, isTauri: true, __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
      harness.calls.push({ command, args });
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
      if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'] }], managedIds: ['codex'], preservedUnknown: [] };
      if (['list_projects', 'list_mcp_definitions', 'list_skill_packages', 'list_skill_recovery_issues', 'scan_native_skills', 'list_native_mcp'].includes(command)) return [];
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
      if (command === 'get_registered_tool_workspace') return {
        probe: { selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available', source: 'npm_shim', detail: null }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null, nativeInstallCommand: null },
        profiles: [{ id: 'p1', tool: 'codex', authentication: { kind: 'oauth', accountId: 'account-a' }, name: '主配置', version: 1, inheritCommon: true, files: {}, connection: { providerId: 'fixture', baseUrl: 'https://quota.example', interfaceFormat: 'openai_responses', model: 'gpt-test' } }], common: null, binding: null, snapshots: [], recoveryNeeded: [], customPath: null,
      };
      if (command === 'list_accounts' && harness.accountsFailed) throw new Error('fixture account service failure');
      if (command === 'list_accounts') return [
        { id: 'account-a', toolId: 'codex', provider: 'openai', label: '工作账号', version: 1, state: 'signed_in', context: { id: 'context-a', toolId: 'codex', root: '/fixtures/accounts/a', configRoot: '/fixtures/accounts/a', authFiles: [], historyRoots: [], resourceRoot: '/fixtures/accounts/a', environment: {}, removeEnvironment: [], cliArgs: [] }, identity: { subject: 'account-a', email: 'a@example.test', plan: null, source: 'mock' }, retiredContexts: [], pendingLogin: null, checkedAt: null, detail: null },
        { id: 'account-b', toolId: 'codex', provider: 'openai', label: '其他账号', version: 1, state: 'signed_in', context: { id: 'context-b', toolId: 'codex', root: '/fixtures/accounts/b', configRoot: '/fixtures/accounts/b', authFiles: [], historyRoots: [], resourceRoot: '/fixtures/accounts/b', environment: {}, removeEnvironment: [], cliArgs: [] }, identity: null, retiredContexts: [], pendingLogin: null, checkedAt: null, detail: null },
      ] satisfies AuthAccount[];
      if (command === 'account_capabilities') return [{ toolId: 'codex', provider: 'openai', version: '0.160.0', managedLogin: true, importNative: true, methods: ['browser', 'device'], reason: '隔离测试账号', identitySource: 'mock', refreshOwner: 'native_cli', acceptance: 'mock only' }] satisfies AccountCapability[];
      if (command === 'discover_native_logins') return { toolId: args.toolId, checkedAt: 0, logins: [] };
      if (command === 'ensure_profile_usage') return automatic ? harness.queries[0] : null;
      if (command === 'list_usage_queries') return structuredClone(harness.queries);
      if (command === 'list_usage_cache') return structuredClone(harness.cache);
      if (command === 'list_usage_samples') return structuredClone(harness.samples.filter((sample: any) => sample.queryId === args.queryId));
      if (command === 'usage_presets') return [{ id: 'official-codex', label: 'Codex 官方订阅', description: '由原生 CLI 查询，同一账号上下文；不推测 token 总量。', config: officialConfig, credentials: [] }, { id: 'glm-cn', label: 'GLM 中国大陆', description: '查询 Coding Plan', config, credentials: [{ name: 'api_key', label: '套餐 Key', instructions: '填写套餐查询凭据', allowedOrigins: ['https://quota.example'] }] }, { id: 'custom-example', label: 'JavaScript 示例', description: '复制为自己的脚本', config: { ...config, program: { kind: 'javascript', source: 'async function query(ctx) {\n  throw new Error("测试错误");\n}' } }, credentials: [] }];
      if (command === 'usage_builtin_script') return 'async function query(ctx) {\n  throw new Error("测试错误");\n}';
      if (automatic && command === 'refresh_usage_query') { harness.cache = [{ queryId: 'q1', generation: 1, success: { execution: { kind: 'saved', queryId: 'q1', generation: 1, identity: config.identity }, source: 'profile:glm:1:1', attemptedAt: '2026-01-01T00:00:00Z', measuredAt: '2026-01-01T00:00:00Z', result }, attemptedAt: '2026-01-01T00:00:00Z', errors: [], nextAllowedAt: 0, nextAutoAt: 0, failures: 0, authPaused: false, refreshing: false }]; return; }
      if (command === 'refresh_usage_query') { harness.cache[0].errors = [{ code: 'rate_limit', message: '请求受限，请稍后刷新', stage: 'http', retryAfterSeconds: 600, metricId: null }]; harness.cache[0].nextAllowedAt = Math.floor(Date.now() / 1000) + 600; return; }
      if (command === 'cancel_usage_refresh') { harness.cache[0].refreshing = false; harness.cache[0].errors = [{ code: 'cancelled', message: '额度刷新已取消' }]; return; }
      if (command === 'create_usage_test') { if (harness.holdReserve) await new Promise<void>(resolve => { harness.releaseReserve = resolve; }); return `test-${++harness.testCount}`; }
      if (command === 'cancel_usage_test') return;
      if (command === 'test_usage_query') { if (harness.holdTest) await new Promise<void>(resolve => { harness.releaseTest = resolve; }); return { execution: { kind: 'draft', executionId: args.executionId, draftRevision: args.draftRevision }, result: null, error: { code: 'script', stage: 'script', message: '测试错误', scriptLine: 2 }, elapsedMs: 12, stage: 'script', preview: '', requestOrigins: ['https://quota.example'] }; }
      if (command === 'save_usage_query') {
        if (harness.holdSave) await new Promise<void>(resolve => { harness.releaseSave = resolve; });
        if (harness.saveError) throw { code: 'storage', message: harness.saveError, stage: 'storage' };
        const query = { id: args.draft.id ?? 'q2', version: 2, generation: 2, config: args.draft.config, credentials: [] };
        harness.queries = [...harness.queries.filter(q => q.id !== query.id), query];
        return { query, credentialCleanupPending: false };
      }
      if (command === 'delete_usage_query') { harness.queries = harness.queries.filter(q => q.id !== args.id); return { credentialCleanupPending: false }; }
      return null;
    } } });
  }, automatic);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await expect(page.getByText(automatic ? '官方套餐' : '测试套餐', { exact: true })).toBeVisible();
}
/** The readings open their own details; the settings and another query are in the menu of the row. */
const openDetails = (page: Page) => page.locator('[data-quota-summary]').first().click();
async function fromRowMenu(page: Page, name: string) {
  await page.getByRole('button', { name: '主配置 更多操作' }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}
const harness = (page: Page, action: string) => page.evaluate(action);

test('profile quota preserves overage, missing values, expiry and last success after rate limit', async ({ page }) => {
  await setup(page);
  await expect(page.getByText('已用 125%')).toBeVisible();
  await expect(page.getByText('剩余 -25 次')).toBeVisible();
  await expect(page.getByText('比例未知')).toBeVisible();
  await expect(page.getByText('无限额', { exact: true })).toBeVisible();
  await expect(page.getByText('永不过期')).toBeVisible();
  // The row says that the reading is old; its tooltip and the details say what is due.
  await expect(page.getByTitle(/滚动恢复时间已到，待刷新/).first()).toBeVisible();
  await expect(page.getByText(/有效期至/)).not.toBeVisible();
  await openDetails(page);
  await expect(page.getByText(/滚动恢复时间已到，待刷新/)).toBeVisible();
  await expect(page.getByText(/有效期至/)).toBeVisible();
  await page.getByRole('button', { name: '刷新额度' }).click();
  await expect(page.getByText('请求受限，请稍后刷新')).toBeVisible();
  // 展开额度详情后折叠摘要不再重复展示；超额度百分比仍要在详情里可见。
  await expect(page.getByText('已用 125%').filter({ visible: true })).toBeVisible();
  await expect(page.locator('[data-quota-summary]')).toHaveAttribute('title', /更新于 .+ · 已过期$/);
  await expect(page.getByText(/最近成功：/)).toBeVisible();
  await expect(page.getByRole('button', { name: /秒后可刷新/ })).toBeDisabled();
  await page.getByRole('button', { name: '主配置 更多操作' }).click();
  await expect(page.getByRole('menuitem', { name: /秒后可刷新/ })).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: '刷新额度' })).toHaveCount(0);
  expect(await harness(page, `window.quotaHarness.calls.filter(c => c.command === 'refresh_usage_query').length`)).toBe(1);
});

test('preset and script editor test current draft without saving or refreshing, then save only', async ({ page }) => {
  await setup(page);
  await fromRowMenu(page, '额度设置');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('自动刷新')).toHaveValue('0');
  await expect(dialog.getByLabel('凭据值 1')).toHaveValue('');
  await dialog.getByRole('button', { name: '复制为自定义脚本' }).click();
  await expect(dialog.getByRole('textbox', { name: '额度查询脚本' })).toContainText('async function query');
  await dialog.getByRole('button', { name: '测试当前草稿' }).click();
  await expect(dialog.getByText('测试错误（第 2 行）')).toBeVisible();
  await expect(dialog.getByText(/耗时 12 ms/)).toBeVisible();
  await expect(dialog.getByText(/请求目标（不含路径及参数）：https:\/\/quota.example/)).toBeVisible();
  expect(await harness(page, `window.quotaHarness.calls.filter(c => ['save_usage_query', 'refresh_usage_query'].includes(c.command)).length`)).toBe(0);
  await dialog.getByLabel('查询名称').fill('保存的新名称');
  await expect(dialog.getByLabel('草稿测试结果')).toHaveCount(0);
  await dialog.getByRole('button', { name: '保存查询' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await harness(page, `window.quotaHarness.calls.filter(c => c.command === 'refresh_usage_query').length`)).toBe(0);
  const saved = await harness(page, `window.quotaHarness.calls.find(c => c.command === 'save_usage_query').args.draft`);
  expect(saved.config.label).toBe('保存的新名称');
  expect(saved.config.program.kind).toBe('javascript');
  expect(saved.credentials[0].value.kind).toBe('keep');
});

test('switching quota presets and closing protect drafts, saved restores the original bindings', async ({ page }) => {
  await setup(page);
  await fromRowMenu(page, '额度设置');
  const dialog = page.getByRole('dialog', { name: '额度查询设置' });
  const preset = dialog.getByLabel('查询预设');
  const name = dialog.getByLabel('查询名称');
  await preset.selectOption('official-codex');
  await expect(dialog.getByLabel('官方查询账号')).toBeVisible();
  await preset.selectOption('');
  await expect(name).toHaveValue('测试套餐');
  await expect(dialog.getByLabel('额度站点地址')).toHaveValue('https://quota.example');
  await expect(dialog.getByLabel('凭据值 1')).toHaveValue('');
  await name.fill('未完成的额度设置');
  const discard = page.getByRole('dialog', { name: '放弃未保存修改？' });
  await preset.selectOption('custom');
  await discard.getByRole('button', { name: '取消' }).click();
  await expect(name).toHaveValue('未完成的额度设置');
  await expect(preset).toHaveValue('');
  await name.press('Escape');
  await discard.getByRole('button', { name: '取消' }).click();
  await expect(name).toHaveValue('未完成的额度设置');
  await dialog.getByRole('button', { name: '保存查询' }).click();
  await expect(dialog).toHaveCount(0);
  const draft = await harness(page, "window.quotaHarness.calls.find(c => c.command === 'save_usage_query').args.draft");
  expect(draft.config.program.kind).toBe('builtin');
  expect(draft.credentials[0].value).toEqual({ kind: 'keep' });
  expect(draft.config.parameters).toEqual({ region: 'cn' });
});

test('a short quota dialog exposes errors and keeps a slow save open, deletions require confirmation', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await setup(page);
  await fromRowMenu(page, '额度设置');
  const dialog = page.getByRole('dialog', { name: '额度查询设置' });
  const save = dialog.getByRole('button', { name: '保存查询' });
  const name = dialog.getByLabel('查询名称');
  await expect(dialog.getByLabel('自动刷新')).toBeInViewport({ ratio: 1 });
  await name.fill('正在保存的内容');
  await harness(page, "Object.assign(window.quotaHarness, { holdSave: true, saveError: '查询服务异常' + 'x'.repeat(600) }); true");
  await save.click();
  await expect(save).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+s');
  await expect(dialog).toBeVisible();
  await harness(page, 'window.quotaHarness.releaseSave()');
  await expect(dialog.getByRole('alert')).toContainText('查询服务异常');
  await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });
  await expect(save).toBeInViewport({ ratio: 1 });
  await expect(name).toHaveValue('正在保存的内容');
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await harness(page, "window.quotaHarness.calls.filter(c => c.command === 'save_usage_query').length")).toBe(1);
  const remove = dialog.getByRole('button', { name: '删除查询' });
  await remove.click();
  const confirm = page.getByRole('dialog', { name: '删除额度查询？' });
  await expect(confirm).toContainText('测试套餐');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(name).toHaveValue('正在保存的内容');
  expect(await harness(page, "window.quotaHarness.calls.some(c => c.command === 'delete_usage_query')")).toBe(false);
  await remove.click();
  await confirm.getByRole('button', { name: '删除查询' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await harness(page, "window.quotaHarness.calls.filter(c => c.command === 'delete_usage_query').map(c => c.args)")).toEqual([{ id: 'q1', expectedVersion: 1 }]);
});

test('quota account loading can recover and a different credential destination needs explicit re-entry', async ({ page }) => {
  await setup(page);
  await fromRowMenu(page, '额度设置');
  const dialog = page.getByRole('dialog', { name: '额度查询设置' });
  await harness(page, 'window.quotaHarness.accountsFailed = true');
  await dialog.getByLabel('查询预设').selectOption('official-codex');
  await expect(dialog.getByRole('alert')).toContainText('无法读取账号');
  await harness(page, 'window.quotaHarness.accountsFailed = false');
  await dialog.getByRole('button', { name: '重试读取账号' }).click();
  await expect(dialog.getByLabel('官方查询账号').locator('option')).toHaveCount(2);
  await dialog.getByLabel('查询预设').selectOption('');
  await dialog.getByLabel('额度站点地址').fill('https://another.example');
  await dialog.getByRole('button', { name: '测试当前草稿' }).click();
  await expect(dialog.getByRole('alert')).toContainText('重新填写凭据值');
  expect(await harness(page, "window.quotaHarness.calls.some(c => c.command === 'test_usage_query' || c.command === 'save_usage_query')")).toBe(false);
  await dialog.getByLabel('额度站点地址').fill('https://quota.example');
  await dialog.getByRole('button', { name: '测试当前草稿' }).click();
  await expect(dialog.getByLabel('草稿测试结果')).toBeInViewport();
});

test('official quota selects only profile OAuth identity and hides script credential controls', async ({ page }) => {
  await setup(page);
  await fromRowMenu(page, '额度设置');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('查询预设').selectOption('official-codex');
  await expect(dialog.getByLabel('官方查询账号')).toBeVisible();
  await expect(dialog.getByLabel('官方查询账号').locator('option')).toHaveCount(2);
  await expect(dialog.getByLabel('额度站点地址')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '添加凭据' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '复制为自定义脚本' })).toHaveCount(0);
  await dialog.getByLabel('官方查询账号').selectOption('account-a:context-a');
  await dialog.getByRole('button', { name: '保存查询' }).click();
  const draft = await harness(page, `window.quotaHarness.calls.find(c => c.command === 'save_usage_query').args.draft`);
  expect(draft.config.program).toEqual({ kind: 'official', tool: 'codex', adapterVersion: 1 });
  expect(draft.config.identity.accountId).toBe('account-a');
  expect(draft.config.identity.contextId).toBe('context-a');
  expect(draft.credentials).toEqual([]);
  expect(draft.config.targets).toEqual([]);
});

test('the three visible limits prioritize blockers and keep the period, the full breakdown stays in source order', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 720 });
  await page.addInitScript(() => {
    let state: any;
    Object.defineProperty(window, 'quotaHarness', { configurable: true, get: () => state, set: value => {
      state = value;
      const snapshot = value.cache[0].success;
      snapshot.measuredAt = new Date(Date.now() - 600_000).toISOString();
      const limit = (id: string, name: string, remaining: number) => ({
        ...snapshot.result.metrics[0], id, label: 'Coding Plan · ' + name, used: 100 - remaining, remaining, window: null, expiresAt: null,
      });
      snapshot.result.metrics = [
        limit('normal', '每日', 91),
        limit('low', '每周', 8),
        limit('small', '每月', .001),
        limit('spent', '五小时', 0),
        { ...limit('expired', '会员', 100), unlimited: true, expiresAt: new Date(Date.now() - 60_000).toISOString() },
        { ...limit('over', '附加包', -1), subject: 'extra' },
      ];
    } });
  });
  await setup(page);
  const summary = page.locator('[data-quota-summary]').first();
  const metrics = summary.locator('[data-quota-metric]');
  await expect(metrics).toHaveCount(3);
  for (const [index, [period, warning]] of [['五小时', '已用尽'], ['会员', '已到期'], ['附加包', '已超额']].entries()) {
    const row = metrics.nth(index);
    await expect(row.getByText(period, { exact: true })).toHaveAttribute('title', 'Coding Plan · ' + period);
    await expect(row.getByText(warning, { exact: true })).toBeVisible();
  }
  await expect(summary).toContainText('读数已过期');
  await expect(summary.getByText('另有 3 项，2 项需留意')).toBeVisible();
  await openDetails(page);
  const cards = page.locator('[data-quota-metric][data-detail]');
  await expect(cards).toHaveCount(6);
  expect(await cards.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-quota-metric'))))
    .toEqual(['normal', 'low', 'small', 'spent', 'expired', 'over']);
  await expect(cards.nth(2)).toContainText('剩余 0.001 次');
  await expect(cards.nth(2)).toContainText('余量偏低');
  await expect(cards.nth(4)).toContainText('已到期');
  await expect(cards.nth(4)).toContainText('有效期至');
});

for (const width of [860, 1003, 1280]) test(`limits of one plan are told apart and stay inside their cards at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 780 });
  await page.addInitScript(() => {
    // The names, numbers and dates that a Sub2API site returns.
    const plan = (period: string, total: number, used: number, hours: number) => ({ id: `sub2api-plan-${period}`, label: `Key 所属套餐 · ${period}`, subject: 'plan', subjectId: null,
      unit: { kind: 'currency', code: 'USD' }, used, remaining: total - used, total, sourcePercent: null, unlimited: false, expiresAt: '2027-09-06T16:21:04Z', neverExpires: false,
      window: { durationSeconds: hours * 3600, resetsAt: period === 'weekly' ? '2020-01-01T00:00:00Z' : null, recovery: 'fixed' }, missingReason: null });
    let harness: any;
    Object.defineProperty(window, 'quotaHarness', { configurable: true, get: () => harness, set: (value) => {
      harness = value;
      value.queries[0].config.program = { kind: 'builtin', provider: 'sub2api', templateVersion: 1 };
      value.cache[0].success.result.metrics = [plan('daily', 120, 3.738, 24), plan('weekly', 600, 118.0749, 168)];
    } });
  });
  await setup(page);
  const summary = page.locator('[data-quota-summary]').first();
  for (const name of ['每日额度', '每周额度']) {
    const label = summary.getByText(name, { exact: true });
    await expect(label).toBeVisible();
    expect(await label.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  await expect(summary.getByText('待刷新', { exact: true })).toBeVisible();
  await openDetails(page);
  const cards = page.locator('[data-quota-metric][data-detail]');
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(1)).toContainText('7 天窗口 · 重置时间已到，待刷新');
  // The numbers were pushed out of the card to the left.
  expect(await cards.evaluateAll((nodes) => nodes.flatMap((card) => {
    const box = card.getBoundingClientRect();
    return [...card.querySelectorAll('*')].filter((node) => { const own = node.getBoundingClientRect(); return own.left < box.left || own.right > box.right; }).map((node) => node.textContent);
  }))).toEqual([]);
  // Both limits end with the plan, which is said once.
  await expect(page.getByText(/有效期至/)).toHaveCount(1);
});
