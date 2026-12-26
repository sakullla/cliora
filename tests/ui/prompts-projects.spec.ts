import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installWorkspaceFixtures } from '../../scripts/capture-workspace-fixtures.mjs';
import { installPromptFixtureBridge, installRichPromptFixtures } from '../../scripts/capture-prompt-fixtures.mjs';
import { stageMenuAction } from './stageMenu';

async function install(page: Page, remote = false, { theme = 'light', language = 'zh' } = {}) {
  await page.addInitScript(({ remote, theme, language }) => {
    const handlers: Record<string, number> = {}; const callbacks: Array<(value: unknown) => void> = [];
    if (remote) localStorage.setItem('cliora:remote-target', 'remote-a');
    const target = { id: 'remote-a', name: 'Fixture host', host: 'fixture.invalid', user: 'fixture', port: 22, enabled: true, authMethod: 'key', identityFile: null, sshConfig: null, defaultPath: '/srv', createdAt: 1, updatedAt: 1 };
    const sessions = [{ id: 's-a', toolId: 'codex', projectId: null, directory: '/work/commerce/team-0/api', running: true, mode: 'normal', exitCode: null }, { id: 's-b', toolId: 'codex', projectId: null, directory: '/work/payments/api', running: true, mode: 'normal', exitCode: null }];
    const calls: Array<{ command: string; args: unknown }> = [];
    Object.assign(window, { isTauri: true, __promptBaseCalls: calls, __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} }, __TAURI_INTERNALS__: {
      transformCallback: (callback: (value: unknown) => void) => { callbacks.push(callback); return callbacks.length - 1; },
      invoke: async (command: string, args: Record<string, any> = {}) => {
        calls.push({ command, args });
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme, language, remote_ssh_enabled: remote }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: 'terminal', interfaceFormats: [], nativeConfig: { state: 'supported', reason: '' }, launch: { state: 'supported', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'get_launch_settings' || command === 'set_preferred_terminal') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], worktreeLaunch: 'direct' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'list_remote_targets') return remote ? [target] : [];
        if (command === 'list_workbench_sessions') return remote ? [] : sessions;
        if (command === 'replay_workbench_session') return btoa('ready\r\n');
        if (command === 'plugin:event|listen') { handlers[args.event] = args.handler; return args.handler; }
        if (command === 'plugin:event|unlisten') return null;
        if (command === 'get_registered_tool_workspace') return { profiles: [], snapshots: [], recoveryNeeded: [], common: null, customPath: null, probe: { selectedPath: '/fixture/codex', installations: [{ path: '/fixture/codex', version: '0.160.0', status: 'available' }], nativeFiles: [], interfaceFormats: [], providerPresets: [], dependencies: [], nativeWrites: { state: 'supported', reason: '' }, installUrl: '', upgradeHint: '' } };
        if (command.startsWith('list_')) return [];
        return null;
      },
    } });
  }, { remote, theme, language });
  await page.addInitScript(installWorkspaceFixtures);
  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(installRichPromptFixtures);
  await page.goto('/');
  await page.evaluate(() => { (window as any).__workspaceFixture.contexts = [{ sessionId: 's-a', workspaceId: 'workspace-commerce', repositoryId: 'repo-0', hostId: 'local', directory: '/work/commerce/team-0/api' }, { sessionId: 's-b', workspaceId: 'workspace-payments', repositoryId: 'pay-api', hostId: 'local', directory: '/work/payments/api' }]; });
}
async function library(page: Page) { await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click(); return page.locator('[data-prompt-library]'); }
async function composer(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.locator('[data-session-id="s-a"]').click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await stageMenuAction(page, /^快捷输入/);
  return stage.getByRole('region', { name: '多行输入与提示词投递' });
}

test('full-body prompt search is paged, scope-aware, and inserts without sending or replacing drafts', async ({ page }) => {
  await install(page);
  const pane = await composer(page); const draft = pane.getByRole('textbox'); await draft.fill('已有草稿');
  await pane.getByRole('button', { name: '查找提示词', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '查找提示词' });
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('项目 B 发布');
  await expect(picker.getByText('没有匹配的提示词', { exact: true })).toBeVisible();
  await picker.getByRole('radio', { name: '全部提示词', exact: true }).click();
  await picker.getByRole('button', { name: '项目 B 发布', exact: true }).click();
  await expect(picker).toContainText('支付系统');
  await expect(picker.locator('pre')).toHaveText('B-only-secret-scope');
  await picker.getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(draft).toHaveValue('已有草稿\nB-only-secret-scope');
  expect(await page.evaluate(() => (window as any).__promptBaseCalls.filter((call: any) => call.command === 'write_workbench_session').length)).toBe(0);
  await pane.getByRole('button', { name: '查找提示词', exact: true }).click();
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('全文后段命中-119');
  const match = picker.getByRole('button', { name: '模板 119', exact: true });
  await expect(match).toBeEnabled();
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).press('ArrowDown');
  await expect(match).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(picker.locator('pre')).toContainText('全文后段命中-119');
  await page.keyboard.press('Control+Enter');
  await expect(draft).toHaveValue(/^已有草稿\nB-only-secret-scope\n[\s\S]*全文后段命中-119/);
  expect(await page.evaluate(() => (window as any).__promptBaseCalls.filter((call: any) => call.command === 'write_workbench_session').length)).toBe(0);
});

test('late prompt body reads cannot insert into a different session', async ({ page }) => {
  await install(page); const pane = await composer(page);
  await pane.getByRole('textbox').fill('A draft');
  await pane.getByRole('button', { name: '查找提示词', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '查找提示词' });
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('通用审查');
  await page.evaluate(() => { (window as any).__promptFixture.delayNextRead = true; });
  await picker.getByRole('button', { name: '通用审查', exact: true }).click();
  await expect.poll(() => page.evaluate(() => typeof (window as any).__promptFixture.delayedRead)).toBe('function');
  await picker.getByRole('button', { name: '关闭', exact: true }).click();
  await page.locator('[data-session-id="s-b"]').click();
  await expect(page.locator('[data-session-id="s-b"]')).toHaveAttribute('aria-selected', 'true');
  const input = page.getByRole('region', { name: '当前会话' }).getByRole('region', { name: '多行输入与提示词投递' }).getByRole('textbox');
  await expect(input).toHaveValue('');
  await input.fill('B draft');
  await page.evaluate(() => (window as any).__promptFixture.delayedRead());
  await expect(input).toHaveValue('B draft');
});

test('batch import previews multiline files and retries only unfinished entries', async ({ page }) => {
  await install(page); const panel = await library(page);
  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('menuitem', { name: '批量导入', exact: true }).click();
  const input = page.getByRole('dialog', { name: '导入提示词' });
  await input.getByLabel('JSON 内容').fill(JSON.stringify([{ title: 'first', body: 'one\ntwo' }, { title: 'broken', body: 'preserved' }]));
  await page.evaluate(() => { (window as any).__promptFixture.failTitle = 'broken'; });
  await input.getByRole('button', { name: '预览导入' }).click();
  const preview = page.getByRole('dialog', { name: '确认导入内容' });
  await expect(preview.getByLabel('正文')).toHaveValue('one\ntwo');
  await preview.getByRole('button', { name: '保存所选 2 条' }).click();
  await expect(preview.getByRole('status').filter({ hasText: '已保存' })).toHaveCount(1);
  await expect(preview.getByRole('status').filter({ hasText: '失败' })).toHaveCount(1);
  await page.evaluate(() => { (window as any).__promptFixture.failTitle = ''; });
  await preview.getByRole('button', { name: '重试未完成条目' }).click();
  await expect(preview.getByRole('status').filter({ hasText: '已保存' })).toHaveCount(2);
  expect(await page.evaluate(() => (window as any).__promptFixture.documents.local.filter((item: any) => ['first', 'broken'].includes(item.title)).length)).toBe(2);
  await preview.getByRole('button', { name: '关闭', exact: true }).click();
  await panel.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('menuitem', { name: '批量导入', exact: true }).click();
  await input.getByLabel('JSON 内容').fill('[{"title":"cancelled","body":"not saved"}]');
  await input.getByRole('button', { name: '预览导入' }).click();
  await preview.getByRole('button', { name: '关闭', exact: true }).click();
  expect(await page.evaluate(() => (window as any).__promptFixture.documents.local.some((item: any) => item.title === 'cancelled'))).toBe(false);
});

test('batch classification changes scope and tags while preserving full text', async ({ page }) => {
  await install(page); const panel = await library(page);
  await panel.getByRole('textbox', { name: '搜索资料' }).fill('通用审查');
  await panel.getByLabel('选择 通用审查', { exact: true }).check();
  await panel.getByRole('button', { name: '批量归类', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '批量归类' });
  await dialog.getByRole('button', { name: '适用范围', exact: true }).click();
  await page.getByRole('option', { name: /^电商平台/ }).first().click();
  await dialog.getByRole('button', { name: '应用到所选条目' }).click();
  await expect(dialog.getByRole('status')).toContainText('已保存');
  const saved = await page.evaluate(() => (window as any).__promptFixture.documents.local.find((item: any) => item.id === 'general'));
  expect(saved.body).toBe('先检查边界，再检查错误恢复。'); expect(saved.scope).toEqual({ kind: 'workspace', workspaceId: 'workspace-commerce' });
});

test('scope choices follow project edits made elsewhere without reopening the library', async ({ page }) => {
  await install(page); const panel = await library(page);
  await panel.getByRole('textbox', { name: '搜索资料' }).fill('通用审查');
  await panel.getByLabel('选择 通用审查', { exact: true }).check();
  await panel.getByRole('button', { name: '批量归类', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '批量归类' });
  await page.evaluate(() => {
    const fixture = (window as any).__workspaceFixture;
    fixture.workspaces[0].name = '电商平台（改名）';
    fixture.workspaces.push({ id: 'workspace-new', name: '新建的项目', revision: 1, manifestPath: null, manifestRevision: null, error: null, repositories: [] });
    window.dispatchEvent(new CustomEvent('cliora:business-workspaces-changed', { detail: {} }));
  });
  await dialog.getByRole('button', { name: '适用范围', exact: true }).click();
  await expect(page.getByRole('option', { name: /^电商平台（改名）/ }).first()).toBeVisible();
  await expect(page.getByRole('option', { name: /^新建的项目/ })).toBeVisible();
});

test('incoming batch duplicates are visible in an empty library without becoming replacement targets', async ({ page }) => {
  await install(page);
  await page.evaluate(() => {
    (window as any).__promptFixture.documents.local = [];
    // Native contract fixture; Rust tests independently exercise duplicate detection.
    const original = (window as any).__TAURI_INTERNALS__.invoke;
    (window as any).__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      const result = await original(command, args);
      if (command === 'preview_prompt_import') {
        const preview = result.value ?? result;
        preview.rows.forEach((row: any) => {
          row.batchMatches = preview.rows.filter((other: any) => other !== row).map((other: any) => ({ itemId: other.item.itemId, title: other.item.draft.title, sameBody: true }));
        });
      }
      return result;
    };
  });
  const panel = await library(page);
  await panel.getByRole('button', { name: '批量导入', exact: true }).click();
  const input = page.getByRole('dialog', { name: '导入提示词' });
  await input.getByLabel('JSON 内容').fill('[{"title":"same","body":"same body"},{"title":"same","body":"same body"}]');
  await input.getByRole('button', { name: '预览导入' }).click();
  const preview = page.getByRole('dialog', { name: '确认导入内容' });
  await expect(preview.getByText(/本批次同名或相同正文/)).toHaveCount(2);
  const rows = preview.locator('[data-import-item]');
  await expect(rows.nth(0).getByRole('option', { name: '替换已有条目' })).toBeDisabled();
  await expect(rows.nth(1).getByRole('option', { name: '替换已有条目' })).toBeDisabled();
  await rows.nth(1).getByRole('checkbox').uncheck();
  await expect(preview.getByText(/本批次同名或相同正文/)).toHaveCount(0);
  await rows.nth(1).getByRole('checkbox').check();
  await expect(preview.getByText(/本批次同名或相同正文/)).toHaveCount(2);
  await preview.getByLabel('标题', { exact: true }).fill('different title');
  await preview.getByLabel('正文', { exact: true }).fill('different body');
  await expect(preview.getByText(/本批次同名或相同正文/)).toHaveCount(0);
  await preview.getByLabel('正文', { exact: true }).fill('same body');
  await expect(preview.getByText(/本批次同名或相同正文/)).toHaveCount(2);
  await rows.nth(1).getByRole('combobox').selectOption('skip');
  await expect(preview.getByText(/本批次同名或相同正文/)).toHaveCount(0);
  await preview.getByRole('button', { name: '保存所选 2 条' }).click();
  await expect(preview.getByRole('status').filter({ hasText: '已保存' })).toHaveCount(1);
  await expect(preview.getByRole('status').filter({ hasText: '已跳过' })).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).__promptFixture.documents.local.length)).toBe(1);
});

test('remote prompt edits carry both observed file baselines and retain host identity', async ({ page }) => {
  await install(page, true); const panel = await library(page);
  await panel.getByRole('button', { name: '远端审查', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveAccessibleName('修改提示词');

  const editor = page.getByRole('dialog', { name: '修改提示词' });
  await editor.getByRole('textbox', { name: '资料正文', exact: true }).fill('remote updated\nbody');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).not.toBeVisible();
  const call = await page.evaluate(() => (window as any).__promptFixture.calls.find((item: any) => item.command === 'save_prompt'));
  expect(call.args.targetId).toBe('remote-a');
  expect(Object.keys(call.args.operation.expectedFiles).sort()).toEqual(['$HOME/.cliora/library.json', '$HOME/.cliora/prompts-v1.json'].sort());
  expect(await page.evaluate(() => (window as any).__promptFixture.documents.local.find((item: any) => item.id === 'general').body)).toBe('先检查边界，再检查错误恢复。');
});

test('failed prompt reads reuse a same-scope snapshot across entries but never another project scope', async ({ page }) => {
  await install(page);
  // This test exercises cache identity, not locale-dependent ranking among 120 templates.
  await page.evaluate(() => { const fixture = (window as any).__promptFixture; fixture.documents.local = fixture.documents.local.filter((item: any) => ['general', 'repo-a', 'project-b'].includes(item.id)); });
  const pane = await composer(page);
  await expect.poll(() => page.evaluate(() => (window as any).__promptFixture.calls.some((call: any) => call.command === 'query_prompts' && call.args.query.workspaceId === 'workspace-commerce' && call.args.query.repositoryId === 'repo-0'))).toBe(true);
  await expect(pane.getByRole('button', { name: 'API 回归', exact: true })).toBeVisible();
  await page.evaluate(() => { (window as any).__promptFixture.failRead = true; });
  await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  const place = async (search: string, option: RegExp) => {
    await launcher.getByRole('button', { name: '工作目录 / 项目', exact: true }).click();
    await page.getByRole('textbox', { name: /搜索/ }).last().fill(search);
    await page.getByRole('option', { name: option }).first().click();
  };
  await place('payment-api', /^payment-api 支付系统/);
  await expect(launcher.getByText('暂时无法读取此位置的提示词。', { exact: true })).toBeVisible();
  await expect(launcher.getByRole('button', { name: 'API 回归', exact: true })).toHaveCount(0);
  await expect(launcher.getByTitle('提示词刷新失败，当前显示上次成功读取的内容。', { exact: true })).toHaveCount(0);
  await place('team-0/api', /^api 电商平台/);
  await expect(launcher.getByTitle('提示词刷新失败，当前显示上次成功读取的内容。', { exact: true })).toBeVisible();
  await expect(launcher.getByRole('button', { name: 'API 回归', exact: true })).toBeVisible();
});

test('an empty scoped search offers the all-scope search and double-click inserts the prompt', async ({ page }) => {
  await install(page);
  const pane = await composer(page); const draft = pane.getByRole('textbox');
  await pane.getByRole('button', { name: '查找提示词', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '查找提示词' });
  await expect(picker.getByRole('radio', { name: '电商平台 / api', exact: true })).toHaveAttribute('aria-checked', 'true');
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('项目 B 发布');
  await picker.getByRole('button', { name: '在全部范围中搜索', exact: true }).click();
  await expect(picker.getByRole('radio', { name: '全部提示词', exact: true })).toHaveAttribute('aria-checked', 'true');
  await picker.getByRole('button', { name: '项目 B 发布', exact: true }).dblclick();
  await expect(picker).not.toBeVisible();
  await expect(draft).toHaveValue('B-only-secret-scope');
  expect(await page.evaluate(() => (window as any).__promptBaseCalls.filter((call: any) => call.command === 'write_workbench_session').length)).toBe(0);
});

test('switching the picker scope keeps the dialog still and the rows in place while the new scope loads', async ({ page }) => {
  await install(page);
  const pane = await composer(page);
  await pane.getByRole('button', { name: '查找提示词', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '查找提示词' });
  const results = picker.locator('[data-prompt-results]');
  const rows = picker.locator('[data-prompt-pick]');
  await expect(rows.first()).toBeVisible();
  await expect(results).not.toHaveAttribute('aria-busy', 'true');
  const frame = async () => ({ dialog: await picker.boundingBox(), results: await results.boundingBox() });
  // Measure once the opening animation has settled: finish CSS animations and verify two reads match.
  await picker.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
  let settled = '';
  await expect.poll(async () => {
    const next = JSON.stringify(await frame());
    const same = next === settled;
    settled = next;
    return same;
  }).toBe(true);
  const before = await frame();
  const count = await rows.count();
  // Hold the next prompt queries so the loading state of the other scope can be inspected.
  await page.evaluate(() => {
    const app = window as any; const internals = app.__TAURI_INTERNALS__; const original = internals.invoke;
    app.__heldQueries = [];
    internals.invoke = (command: string, args: unknown) => command === 'query_prompts' && app.__heldQueries
      ? new Promise(resolve => app.__heldQueries.push(() => resolve(original(command, args))))
      : original(command, args);
  });
  await picker.getByRole('radio', { name: '全部提示词', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__heldQueries.length)).toBeGreaterThan(0);
  // While the other scope loads, the previous rows stay (disabled) instead of collapsing to a loading line.
  await expect(results).toHaveAttribute('aria-busy', 'true');
  await expect(rows).toHaveCount(count);
  await expect(rows.first()).toBeDisabled();
  await expect(picker.getByText('正在读取提示词…')).toHaveCount(0);
  expect(await frame()).toEqual(before);
  await page.evaluate(() => { const app = window as any; const held = app.__heldQueries; app.__heldQueries = null; held.forEach((release: () => void) => release()); });
  await expect(results).not.toHaveAttribute('aria-busy', 'true');
  await expect(rows.first()).toBeEnabled();
  // The dialog and the list frame keep one size across both scopes and their tag filter stays in place.
  expect(await frame()).toEqual(before);
  await expect(picker.getByRole('button', { name: '按标签筛选' })).toBeVisible();
  await picker.getByRole('radio', { name: '电商平台 / api', exact: true }).click();
  await expect(results).not.toHaveAttribute('aria-busy', 'true');
  expect(await frame()).toEqual(before);
});

test('quick input keeps one header line and moves prompts that do not fit into a menu', async ({ page }) => {
  await install(page);
  const titles = ['审查当前改动并说明影响用户的行为', '整理发布说明并逐项确认回滚步骤', '排查问题并给出具体文件与建议'];
  await page.evaluate((names) => {
    (window as any).__promptFixture.documents.local = names.map((title, index) => ({ id: `quick-${index}`, title, body: `正文 ${index}`, scope: { kind: 'global' }, tags: [], version: 1, updatedAt: 1, legacyProjectId: null }));
  }, titles);
  const pane = await composer(page);
  const group = pane.getByRole('group', { name: '资料库提示词' });
  const more = group.getByRole('button', { name: '更多提示词', exact: true });
  const find = group.getByRole('button', { name: '查找提示词', exact: true });
  const pills = group.locator('button:visible').filter({ hasText: /审查|整理|排查/ });
  await expect(pane).toContainText('Codex');
  await expect(pane.getByText('/work/commerce', { exact: false })).toHaveCount(0);
  await expect(pane.getByText('api', { exact: true })).toHaveCount(0);
  const draft = pane.getByRole('textbox');
  await draft.fill('第一行\n第二行');
  /** Every visible header control sits on one line, inside the header, without overlapping its neighbour. */
  const layout = () => pane.evaluate((node) => {
    const close = node.querySelector('[aria-label="收起输入面板"]')!;
    const head = close.parentElement!.parentElement!;
    const frame = head.getBoundingClientRect();
    const boxes = [...head.querySelectorAll('button, strong')].filter((item) => getComputedStyle(item).visibility !== 'hidden' && (item as HTMLElement).offsetWidth)
      .map((item) => item.getBoundingClientRect()).sort((a, b) => a.left - b.left);
    return {
      height: frame.height,
      inside: boxes.every((box) => box.left >= frame.left - 1 && box.right <= frame.right + 1),
      apart: boxes.every((box, index) => !index || box.left >= boxes[index - 1].right - 1),
      line: boxes.every((box) => Math.abs((box.top + box.bottom) / 2 - (frame.top + frame.bottom) / 2) <= 3),
    };
  });
  /** The header fits its prompts in the frame that follows a new width; before it, a read still sees those of the old width. */
  const settled = (width: number) => pane.evaluate(async (node, expected) => {
    const group = node.querySelector<HTMLElement>('[role="group"][aria-label="资料库提示词"]')!;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const state = () => JSON.stringify([innerWidth, group.clientWidth, [...group.querySelectorAll('button')].map((button) => getComputedStyle(button).visibility)]);
    while (innerWidth !== expected) await frame();
    await frame();
    for (let before = '', now = state(); before !== now; now = state()) { before = now; await frame(); }
  }, width);
  for (const width of [1360, 900, 720]) {
    await page.setViewportSize({ width, height: 800 });
    await settled(width);
    await expect.poll(async () => { const { height, ...rest } = await layout(); return { ...rest, short: height <= 36 }; }, { message: String(width) }).toEqual({ inside: true, apart: true, line: true, short: true });
    await expect(find).toBeVisible();
    await expect(pane.getByRole('button', { name: /清空/ })).toBeVisible();
    // Pills plus menu entries are always the whole set.
    const shown = await pills.count();
    if (width === 1360) { expect(shown).toBe(3); await expect(more).toHaveCount(0); continue; }
    if (shown === 3) { await expect(more).toHaveCount(0); continue; }
    await more.click();
    await expect(page.getByRole('menu', { name: '更多提示词' }).getByRole('menuitem')).toHaveCount(3 - shown);
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
  }
  // A narrow split leaves about 320px: everything but the menu, search and actions gives way.
  await pane.evaluate((node) => { (node as HTMLElement).style.width = '320px'; });
  await expect.poll(async () => { const { height, ...rest } = await layout(); return { ...rest, short: height <= 36 }; }).toEqual({ inside: true, apart: true, line: true, short: true });
  await expect(find).toBeVisible();
  await more.click();
  await page.getByRole('menuitem').last().click();
  await expect(draft).toHaveValue(/^第一行\n第二行\n正文 \d$/);
  await expect(draft).toBeFocused();
});

test('a new width of the quick input never shows a frame with the prompts of the old one', async ({ page }) => {
  await install(page);
  await page.evaluate((names) => {
    (window as any).__promptFixture.documents.local = names.map((title, index) => ({ id: `quick-${index}`, title, body: `正文 ${index}`, scope: { kind: 'global' }, tags: [], version: 1, updatedAt: 1, legacyProjectId: null }));
  }, ['审查当前改动并说明影响用户的行为', '整理发布说明并逐项确认回滚步骤', '排查问题并给出具体文件与建议']);
  await page.setViewportSize({ width: 1360, height: 800 });
  const pane = await composer(page);
  await expect(pane.getByRole('group', { name: '资料库提示词' }).locator('button:visible').filter({ hasText: /审查|整理|排查/ })).toHaveCount(3);
  const frames = await pane.evaluate(async (node) => {
    const group = node.querySelector<HTMLElement>('[role="group"][aria-label="资料库提示词"]')!;
    const shown = () => [...group.querySelectorAll('button')].filter((button) => /审查|整理|排查/.test(button.textContent ?? '') && getComputedStyle(button).visibility !== 'hidden').length;
    const seen: Array<{ width: number; painted: number; settled: number }> = [];
    for (const width of [900, 640, 420, 760, 1100]) {
      seen.push(await new Promise((resolve) => requestAnimationFrame(() => {
        (node as HTMLElement).style.width = `${width}px`;
        // Posted before the layout of this frame, so it answers right after the paint and before later work.
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          const painted = shown();
          requestAnimationFrame(() => requestAnimationFrame(() => resolve({ width, painted, settled: shown() })));
        };
        channel.port2.postMessage(null);
      })));
    }
    return seen;
  });
  expect(new Set(frames.map((frame) => frame.settled)).size).toBeGreaterThan(1);
  expect(frames.filter((frame) => frame.painted !== frame.settled)).toEqual([]);
});

/** Prompt calls fail on demand: a plain error, a remote-agent error, or only the usage record. */
async function breakPrompts(page: Page) {
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__; const original = internals.invoke;
    (window as any).__break = '';
    internals.invoke = async (command: string, args: unknown) => {
      const mode = (window as any).__break;
      if (mode === 'usage' && command === 'record_prompt_usage') throw { message: 'fixture: usage not saved' };
      if (mode === 'read' && command === 'get_prompt') throw { message: 'fixture: the prompt source on this host is unavailable, check the connection and permissions' };
      if (mode === 'agent' && command === 'get_prompt') throw { code: 'remote_agent_download_failed', message: 'agent download failed', remote: { code: 'remote_agent_download_failed', stage: 'agent_download_failed', reason: 'agent_download_failed', message: 'agent download failed', action: 'Retry the download or import a local agent.', agentTarget: 'x86_64-unknown-linux-musl', releaseUrl: 'https://example.invalid/releases', outcome: 'failed', retryable: true } };
      return original(command, args);
    };
  });
}

// English has the longer labels; the one-line header test above covers the Chinese ones.
test('quick input failures and notices never cover clear or hide', async ({ page }) => {
  const variant = { language: 'en', theme: 'dark', workbench: 'Workbench', open: 'Quick input', dock: 'Multi-line input & library prompts', clear: 'Clear', close: 'Hide input drawer', find: 'Find prompts', retry: 'Retry prompts', retryAgent: 'Retry download', more: 'More prompts', notice: 'Text inserted, but the usage record could not be saved.', titles: ['Review the current changes and explain user impact', 'Prepare release notes and confirm rollback steps', 'Diagnose the problem and suggest specific files'] };
  await install(page, false, variant);
  await page.evaluate((names) => {
    (window as any).__promptFixture.documents.local = names.map((title: string, index: number) => ({ id: `quick-${index}`, title, body: `body ${index}`, scope: { kind: 'global' }, tags: [], version: 1, updatedAt: 1, legacyProjectId: null }));
  }, variant.titles);
  await breakPrompts(page);
  const fail = (mode: string) => page.evaluate((value) => { (window as any).__break = value; }, mode);
  await page.getByRole('button', { name: variant.workbench, exact: true }).click();
  await page.locator('[data-session-id="s-a"]').click();
  await page.getByRole('button', { name: 'More terminal actions', exact: true }).click();
  await page.getByRole('menuitem', { name: new RegExp(`^${variant.open}`) }).click();
  await page.setViewportSize({ width: 900, height: 800 });
  const pane = page.getByRole('region', { name: variant.dock });
  const button = (name: string) => pane.getByRole('button', { name, exact: true });
  const draft = pane.getByRole('textbox');
  const pick = async () => {
    if (await button(variant.more).count()) { await button(variant.more).click(); await page.getByRole('menuitem').first().click(); }
    else await button(variant.titles[0]).click();
  };
  /** The header stays one line and the centre of each button belongs to that button. A tall recovery notice scrolls inside its own area. */
  const layout = () => pane.evaluate((node, close) => {
    const head = node.querySelector(`[aria-label="${close}"]`)!.parentElement!.parentElement!;
    const frame = head.getBoundingClientRect();
    const buttons = [...node.querySelectorAll('button')].filter((item) => item.offsetWidth && getComputedStyle(item).visibility !== 'hidden');
    const card = head.parentElement!.getBoundingClientRect();
    return {
      short: frame.height <= 36,
      covered: buttons.filter((item) => { item.scrollIntoView({ block: 'nearest' }); const box = item.getBoundingClientRect(); const hit = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2); return !hit || !item.contains(hit); }).map((item) => item.textContent || item.getAttribute('aria-label')),
      outside: [...node.querySelectorAll('button, [role="alert"], [role="status"]')].filter((item) => { const box = item.getBoundingClientRect(); return box.width > 0 && getComputedStyle(item).visibility !== 'hidden' && (box.left < card.left - 1 || box.right > card.right + 1); }).length,
      overlap: [...head.querySelectorAll('button, strong')].filter((item) => (item as HTMLElement).offsetWidth && getComputedStyle(item).visibility !== 'hidden').map((item) => item.getBoundingClientRect()).sort((a, b) => a.left - b.left).filter((box, index, all) => index > 0 && box.left < all[index - 1].right - 1).length,
    };
  }, variant.close);
  const clean = { short: true, covered: [], outside: 0, overlap: 0 };
  for (const width of [900, 320]) {
    if (width === 320) await pane.evaluate((node) => { (node as HTMLElement).style.width = '320px'; });
    await draft.fill('one\ntwo');
    await expect.poll(layout, { message: `${width} idle` }).toEqual(clean);
    for (const [mode, retry] of [['read', variant.retry], ['agent', variant.retryAgent]]) {
      await fail(mode);
      await pick();
      await expect(pane.getByRole('alert')).toBeVisible();
      await expect(button(variant.clear)).toBeVisible();
      await expect.poll(layout, { message: `${width} ${mode}` }).toEqual(clean);
      await fail('');
      await button(retry).click();
      await expect(pane.getByRole('alert')).toHaveCount(0);
      await expect(draft).toHaveValue('one\ntwo');
    }
    await fail('usage');
    await pick();
    await expect(pane.getByRole('status').filter({ hasText: variant.notice })).toBeVisible();
    await expect.poll(layout, { message: `${width} notice` }).toEqual(clean);
    // The next pick replaces the old notice instead of stacking on it.
    await fail('');
    await pick();
    await expect(pane.getByRole('status').filter({ hasText: variant.notice })).toHaveCount(0);
    await button(variant.clear).click();
    await expect(draft).toHaveValue('');
  }
  await button(variant.close).click();
  await expect(pane).toHaveCount(0);
});

test('opening the prompt picker does not reflow the quick input behind it', async ({ page }) => {
  await install(page);
  const pane = await composer(page);
  await page.setViewportSize({ width: 1360, height: 800 });
  const group = pane.getByRole('group', { name: '资料库提示词' });
  const shown = () => group.evaluate((node) => [...node.querySelectorAll('button')].filter((item) => !item.closest('dialog') && item.offsetWidth && getComputedStyle(item).visibility !== 'hidden').map((item) => item.getAttribute('aria-label') ?? item.textContent));
  await expect.poll(async () => (await shown()).length).toBeGreaterThan(3);
  const before = await shown();
  await group.getByRole('button', { name: '查找提示词', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '查找提示词' }).locator('[data-prompt-pick]').first()).toBeVisible();
  expect(await shown()).toEqual(before);
});

test('a password written into a prompt is hidden until asked for, and again for the next prompt', async ({ page }) => {
  await install(page);
  await page.evaluate(() => {
    const doc = (id: string, title: string, body: string) => ({ id, title, body, scope: { kind: 'global' }, tags: [], version: 1, updatedAt: 1, legacyProjectId: null });
    (window as any).__promptFixture.documents.local = [doc('plain-a', '示例账号 A', '账号：demo\n密码：sample-pass-1'), doc('plain-b', '示例账号 B', '密码：sample-pass-2')];
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = await library(page);
  const detail = panel.locator('[data-library-detail]');
  await expect(detail.locator('pre')).toContainText('账号：demo');
  await expect(detail.locator('pre')).not.toContainText('sample-pass-1');
  await detail.locator('[data-plain-secrets]').getByRole('button', { name: '显示' }).click();
  await expect(detail.locator('pre')).toContainText('sample-pass-1');
  await panel.getByRole('button', { name: '示例账号 B', exact: true }).click();
  await expect(detail.locator('[data-plain-secrets="1"]')).toBeVisible();
  await expect(detail.locator('pre')).not.toContainText('sample-pass-2');
});

test('a wide library shows the whole prompt, keeps secret references as placeholders, and recovers a failed read', async ({ page }) => {
  await install(page);
  const reference = '{{cliora-secret:00000000-0000-4000-8000-000000000001}}';
  await page.evaluate((reference) => {
    const doc = (id: string, title: string, body: string) => ({ id, title, body, scope: { kind: 'global' }, tags: ['example'], version: 1, updatedAt: 1, legacyProjectId: null });
    (window as any).__promptFixture.documents.local = [
      doc('wide-a', '示例提示词 A', 'A 的正文'),
      doc('wide-b', '示例提示词 B', `${'很长的说明。'.repeat(60)}\n使用 ${reference} 登录示例服务\n最后一行`),
    ];
  }, reference);
  await breakPrompts(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = await library(page);
  const detail = panel.locator('[data-library-detail]');
  await expect(detail).toContainText('A 的正文');

  await panel.getByRole('button', { name: '示例提示词 B', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(detail.locator('pre')).toContainText('最后一行');
  await expect(detail.locator('pre')).toContainText(`使用 ${reference} 登录示例服务`);
  // Showing the detail reads the prompt only; nothing asks for a secret.
  const secretCalls = await page.evaluate(() => (window as any).__promptBaseCalls.map((call: any) => call.command).filter((command: string) => command.includes('secret')));
  expect(secretCalls).toEqual([]);

  // A read that fails keeps the preview, says so and retries in place.
  await page.evaluate(() => { (window as any).__break = 'read'; });
  await panel.getByRole('button', { name: '示例提示词 A', exact: true }).click();
  const failed = detail.getByRole('alert');
  await expect(failed).toContainText('无法读取正文');
  await expect(detail.locator('pre')).toHaveText('A 的正文');
  await page.evaluate(() => { (window as any).__break = ''; });
  await failed.getByRole('button', { name: '重试读取', exact: true }).click();
  await expect(failed).toHaveCount(0);
  await expect(detail.locator('pre')).toHaveText('A 的正文');

  // The row keeps its batch checkbox and its menu carries the other actions.
  await panel.getByRole('checkbox', { name: /示例提示词 A/ }).check();
  await expect(panel.getByRole('toolbar', { name: '批量归类' })).toBeVisible();
  await panel.getByRole('list').getByRole('button', { name: '更多操作' }).first().click();
  await expect(page.getByRole('menuitem')).toHaveCount(6);
});
