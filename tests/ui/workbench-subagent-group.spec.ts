import type { Locator, Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/* The list of parallel subagents (R16): order, folded completed members, readable text,
   and rows and conversation that stay in place while members settle. */

const user = (id: string, text: string, turnId = 'turn-1') => (
  { kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId, subagent: null });

const member = (id: string, extra: Record<string, unknown> = {}) => ({
  kind: 'subagent' as const, id: `sub:${id}`, sessionId: id, parent: null, title: null, description: null, state: 'running', stopReason: null,
  summary: '', cwd: null, additionalDirectories: null, capabilities: ['cancel'], plan: [], config: [], usage: null, turnId: 'turn-1', ...extra,
});
const settled = { state: 'completed', stopReason: 'end_turn' };

/** 14 members in arrival order: every third or so still runs, results are often JSON. */
const fourteen = () => [
  member('d1', { ...settled, title: '审查滚动补偿与虚拟列表', summary: '{"context_type":"worker","status":"completed","summary":"补偿规则已核对"}' }),
  member('r1', { title: '重做工具页配置卡片并核对双额度在窄窗口中的排列方式', description: '调整布局' }),
  member('d2', { ...settled, summary: '{"files":3,"ok":true}', description: '统计改动文件。只读。' }),
  member('d3', { ...settled }),
  member('r2', { title: '子任务', description: '梳理历史会话弹窗的键盘操作。完成后写结论。' }),
  ...Array.from({ length: 4 }, (_, index) => member(`d${index + 4}`, { ...settled, title: `检查模块 ${index + 1}`, summary: '通过' })),
  member('r3', { role: 'reviewer', summary: '{"evidence":["a.ts"],"count":2}' }),
  ...Array.from({ length: 3 }, (_, index) => member(`d${index + 8}`, { ...settled, title: `核对文案 ${index + 1}`, summary: '... "a.ts"],"ok":true}' })),
  member('r4', {}),
];

const shownConversation = (page: Page) => page.locator('[role="tab"][data-session-id][aria-selected="true"]').getAttribute('data-session-id');

/** Opens a conversation with these members. Called again in a test, it goes on in the next conversation, which nobody has touched yet. */
async function open(page: Page, timeline: unknown[], extra: Record<string, unknown> = {}) {
  let id = 'a1';
  if (page.url() === 'about:blank') {
    await installAcpMock(page, { conversations: [snapshot({ id, state: 'running', timeline: timeline as never, ...extra }),
      ...['a2', 'a3', 'a4', 'a5', 'a6'].map((next) => snapshot({ id: next, state: 'running', timeline: [] }))] });
    await openWorkbench(page);
    await page.locator(`[role="tab"][data-session-id="${id}"]`).click();
  } else {
    id = `a${Number((await shownConversation(page))!.slice(1)) + 1}`;
    await page.evaluate(({ next, value }) => {
      const host = window as any;
      host.__seq = (host.__seq ?? 10) + 1;
      host.__acpTest.workItemCancels = [];
      host.__acpSessionState(next, { timeline: value, seq: host.__seq });
    }, { next: id, value: timeline });
    await page.locator(`[role="tab"][data-session-id="${id}"]`).click();
    await page.mouse.move(2, 2);
  }
  const group = page.locator(`[data-acp-body="${id}"] [data-acp-subagent-group]`);
  await expect(group).toBeVisible();
  return group;
}

const patch = async (page: Page, changes: Record<string, Record<string, unknown>>) => page.evaluate(({ id, next }) => {
  const host = window as any;
  const conversation = host.__acpTest.conversations.find((item: any) => item.id === id);
  host.__seq = (host.__seq ?? 10) + 1;
  host.__acpSessionState(id, { timeline: conversation.timeline.map((item: any) => (next[item.id] ? { ...item, ...next[item.id] } : item)), seq: host.__seq });
}, { id: await shownConversation(page), next: changes });

const rows = (group: Locator) => group.locator('[data-grouped]').evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.acpSubagent));

test('R16: 4 running members come first, 10 completed ones are one line, and a match or an original text opens in place', async ({ page }) => {
  await test.step('R16: 4 running members come first, 10 completed ones are one line, and no row shows JSON or a bare generic title', async () => {
    const group = await open(page, [user('u1', '并行处理'), ...fourteen()]);
    await expect(group).toBeVisible();
    expect(await rows(group)).toEqual(['r1', 'r2', 'r3', 'r4']);
    await expect(group.locator('[data-acp-subagent="r2"]')).toHaveAccessibleName('梳理历史会话弹窗的键盘操作');
    await expect(group.locator('[data-acp-subagent="r3"] [data-acp-subagent-action]')).toHaveCount(0);
    await expect(group.locator('[data-acp-subagent="r1"]')).toContainText('进行中');

    const toggle = group.locator('[data-acp-subagent-done-toggle="10"]');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toHaveText('已完成 10 项');
    await toggle.press('Enter');
    expect(await rows(group)).toHaveLength(14);
    const titles = await group.locator('[data-grouped]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')));
    expect(new Set(titles).size).toBe(14);
    expect(titles).not.toContain('子任务');
    expect(await group.innerText()).not.toMatch(/[{}]|"ok"|context_type/);
    await expect(group.locator('[data-acp-subagent="d1"]')).toContainText('补偿规则已核对');
    await toggle.press('Enter');
    expect(await rows(group)).toHaveLength(4);
  });
  await test.step('R16: find opens the completed line for a match inside it', async () => {
    const group = await open(page, [user('u1', '并行处理'), member('run', { title: '进行中项' }), member('ok', { ...settled, title: '检索', summary: 'NEEDLE_DONE 已核对' })]);
    await expect(group).toBeVisible();
    expect(await rows(group)).toEqual(['run']);
    await page.keyboard.press('ControlOrMeta+Shift+F');
    await page.locator('[role="search"][data-find-mode]').getByRole('searchbox').fill('NEEDLE_DONE');
    await expect(group.locator('[data-acp-subagent="ok"]')).toHaveAttribute('data-open', 'true');
    await expect(group.locator('[data-acp-subagent="ok"] mark')).toContainText('NEEDLE_DONE');
    // Folding it again is the reader's choice and holds while the match stays active.
    await group.locator('[data-acp-subagent-done-toggle]').click();
    await expect(group.locator('[data-acp-subagent="ok"]')).toHaveCount(0);
  });
  await test.step('R16: the original of a JSON result is available in the row and in the inspector', async () => {
    const summary = JSON.stringify({ summary: '已核对', concerns: Array.from({ length: 80 }, (_, index) => `RAWNEEDLE ${index}`) });
    const group = await open(page, [user('u1', '并行处理'), ...running('run'), member('bad', { title: '结果项', state: 'failed', summary })]);
    const check = async (scope: Locator) => {
      const original = scope.locator('[data-acp-subagent-raw]');
      await expect(scope).toContainText('已核对');
      await expect(scope).not.toContainText('RAWNEEDLE');
      await original.getByRole('button', { name: '显示原文' }).click();
      await expect(original.locator('pre')).toHaveText(summary);
      expect(await original.locator('pre').evaluate((el) => el.scrollHeight > el.clientHeight && el.clientHeight <= 240 && el.scrollWidth <= el.clientWidth)).toBe(true);
      await original.getByRole('button').click();
      await expect(original.locator('pre')).toHaveCount(0);
    };
    await toggleOf(group, 'bad').click();
    await check(group.locator('[data-acp-subagent="bad"]'));
    await group.locator('[data-acp-subagent-inspect="bad"]').click();
    await check(page.locator('[data-acp-subagent-inspector]'));
  });
  await test.step('R16: details are an icon that shows on hover', async () => {
    const group = await open(page, [user('u1', '并行处理'), member('a', { title: '任务 a' }), member('b', { title: '任务 b' })]);
    const inspect = group.locator('[data-acp-subagent-inspect="a"]');
    await page.mouse.move(2, 2);
    await expect(inspect).toHaveCSS('opacity', '0');
    await expect(inspect).toHaveAccessibleName('在右侧检视器查看完整详情');
    await group.locator('[data-acp-subagent="a"]').hover();
    await expect(inspect).toHaveCSS('opacity', '1');
  });
});

test('R16: waiting and failed members come first and can be handled in place; a parent with running children is not completed', async ({ page }) => {
  const group = await open(page, [
    user('u1', '并行处理'),
    member('ok', { ...settled, title: '已完成' }),
    member('run', { title: '进行中项' }),
    member('parent', { ...settled, title: '父项' }),
    member('leaf', { title: '下级检索', parent: 'parent' }),
    member('bad', { title: '失败项', state: 'failed', summary: '{"status":"failed","error":"构建失败"}' }),
    member('ask', { title: '待审批项' }),
    toolItem('perm', { title: '执行部署', toolKind: 'execute', status: 'pending', turnId: 'turn-1', subagent: 'ask', permission: { requestId: 'req-1', turnId: 'turn-1', options: [{ optionId: 'ok', name: '允许一次', kind: 'allow_once' }] } }),
  ], { state: 'waiting_permission', pending: ['req-1'] });
  await expect(group).toBeVisible();
  expect(await rows(group)).toEqual(['ask', 'bad', 'run', 'parent']);
  await expect(group).toHaveAttribute('data-state', 'action');
  await expect(group.locator('[data-acp-subagent="ask"]')).toContainText('等你处理');
  await expect(group.locator('[data-acp-subagent="bad"]')).toContainText('构建失败');
  await expect(group.locator('[data-acp-subagent="parent"]')).toContainText('下级检索 · 进行中');
  await expect(group.locator('[data-acp-subagent-done-toggle="1"]')).toBeVisible();

  await group.locator('[data-acp-subagent="run"] [data-work-cancel="session"]').click();
  expect(await page.evaluate(() => (window as any).__acpTest.workItemCancels)).toEqual([['a1', 'session', 'run', null]]);
});

const cancels = (page: Page) => page.evaluate(() => ((window as any).__acpTest.workItemCancels ?? []).map((entry: unknown[]) => entry[2]));
const stop = (group: Locator, id: string) => group.locator(`[data-acp-subagent="${id}"] [data-work-cancel="session"]`);
const toggleOf = (group: Locator, id: string) => group.locator(`[data-acp-subagent="${id}"] button[aria-expanded]`).first();
const centre = async (target: Locator) => { const box = (await target.boundingBox())!; return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; };
/** Every drawn row with its vertical place. */
const layout = (group: Locator) => group.locator('[data-grouped]').evaluateAll((nodes) => nodes.map((node) => [(node as HTMLElement).dataset.acpSubagent, node.getBoundingClientRect().top]));
const running = (...names: string[]) => names.map((id) => member(id, { title: `任务 ${id}` }));

test('a failed stop is visible on the correct collapsed member and can be retried', async ({ page }) => {
  const group = await open(page, [user('u1', '并行处理'), ...running('a', 'b')]);
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = async (command: string, args: unknown) => {
      if (command === 'acp_cancel_work_item') {
        api.invoke = invoke;
        throw new Error('停止失败，请重试');
      }
      return invoke(command, args);
    };
  });
  const row = group.locator('[data-acp-subagent="b"]');
  await stop(group, 'b').click();
  await expect(row.getByRole('alert')).toContainText('停止失败，请重试');
  await expect(toggleOf(group, 'b')).toHaveAttribute('aria-expanded', 'false');
  await expect(stop(group, 'b')).toHaveAccessibleDescription('任务 b');
  await stop(group, 'b').press('Enter');
  await expect(row.getByRole('alert')).toHaveCount(0);
  expect(await cancels(page)).toEqual(['b']);
});

test('a narrow split keeps the task title and exposes stop and details together on focus', async ({ page }) => {
  const title = '检查所有仓库配置与历史会话的按键和命令选项是否一致';
  const group = await open(page, [user('u1', '并行处理'), member('a', { title, summary: '正在核对最近的工作目录' }), ...running('b')]);
  await page.locator('[data-acp-body="a1"]').evaluate((node) => { node.style.maxWidth = '320px'; });
  await page.mouse.move(2, 2);
  await expect(stop(group, 'a')).toHaveCSS('opacity', '0');
  const button = toggleOf(group, 'a');
  await button.focus();
  await expect(stop(group, 'a')).toHaveCSS('opacity', '1');
  await expect(stop(group, 'b')).toHaveCSS('opacity', '0');
  await expect(inspectOf(group, 'a')).toHaveCSS('opacity', '1');
  await expect(inspectOf(group, 'a')).toHaveAccessibleDescription(title);
  await expect(stop(group, 'a')).toHaveAccessibleName('停止此项');
  expect(await button.locator('strong').evaluate((node) => node.clientWidth)).toBeGreaterThanOrEqual(140);
  await button.press('Enter');
  await expect(button.locator('strong')).toHaveText(title);
  expect(await button.locator('strong').evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  expect(await group.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
});

test('R16: rows in use by pointer or keyboard stay, so stop hits the intended one, and a stop without purpose does nothing', async ({ page }) => {
  await test.step('R16: the row under the pointer stays while others settle, so stop hits the intended one', async () => {
    const group = await open(page, [user('u1', '并行处理'), ...running('a', 'b', 'c', 'd')]);
    await expect(group).toBeVisible();
    const point = await centre(stop(group, 'b'));
    // Straight from outside onto the button: no other row was touched.
    await page.mouse.move(2, 2);
    await page.mouse.move(point.x, point.y);
    const before = await layout(group);
    await patch(page, { 'sub:a': settled });
    await expect(group.locator('[data-acp-subagent="a"]')).toHaveAttribute('data-subagent-status', 'done');
    await patch(page, { 'sub:c': { state: 'failed' }, 'sub:d': settled });
    await expect(group.locator('[data-acp-subagent="c"]')).toHaveAttribute('data-subagent-status', 'failed');
    expect(await layout(group)).toEqual(before);
    await page.mouse.down();
    await page.mouse.up();
    expect(await cancels(page)).toEqual(['b']);

    // The click left its focus on the button; the list settles with the pointer gone.
    await expect(stop(group, 'b')).toBeFocused();
    await page.mouse.move(2, 2);
    await expect.poll(() => rows(group)).toEqual(['c', 'b']);
  });
  await test.step('R16: a stop button that lost its purpose keeps its place and does nothing', async () => {
    const group = await open(page, [user('u1', '并行处理'), ...running('a', 'b', 'c')]);
    await expect(group).toBeVisible();
    const point = await centre(stop(group, 'b'));
    await page.mouse.move(point.x, point.y);
    await patch(page, { 'sub:a': settled, 'sub:b': settled });
    await expect(stop(group, 'b')).toHaveAttribute('aria-disabled', 'true');
    await page.mouse.down();
    await page.mouse.up();
    expect(await cancels(page)).toEqual([]);
    await expect(group.locator('[data-acp-subagent="b"]')).not.toHaveAttribute('data-open', 'true');
    await expect(page.locator('[data-acp-subagent-inspector]')).toHaveCount(0);
  });
  await test.step('R16: keyboard focus on a stop button holds the list and stops that member', async () => {
    const group = await open(page, [user('u1', '并行处理'), ...running('a', 'b', 'c')]);
    await expect(group).toBeVisible();
    await page.mouse.move(2, 2);
    await toggleOf(group, 'b').focus();
    await page.keyboard.press('Tab');
    await expect(group.locator('[data-acp-subagent-inspect="b"]')).toHaveCSS('opacity', '1');
    await page.keyboard.press('Tab');
    await expect(stop(group, 'b')).toBeFocused();
    const before = await layout(group);
    await patch(page, { 'sub:a': settled, 'sub:c': { state: 'failed' } });
    await expect(group.locator('[data-acp-subagent="c"]')).toHaveAttribute('data-subagent-status', 'failed');
    expect(await layout(group)).toEqual(before);
    await page.keyboard.press('Enter');
    expect(await cancels(page)).toEqual(['b']);
    await patch(page, { 'sub:b': { state: 'cancelled' } });
    await expect(stop(group, 'b')).toBeFocused();
    await stop(group, 'b').evaluate((node) => (node as HTMLElement).blur());
    await expect.poll(() => rows(group)).toEqual(['c', 'b']);
  });
  await test.step('R16: while the list is in use, hidden and new members turn up below everything shown', async () => {
    const group = await open(page, [user('u1', '并行处理'), ...running('a', 'b'), member('ok', { ...settled, title: '完成项' }), member('ok2', { ...settled, title: '完成项二' })]);
    await expect(group).toBeVisible();
    const line = group.locator('[data-acp-subagent-done-toggle]');
    await toggleOf(group, 'b').hover();
    const before = await layout(group);
    const lineTop = (await line.boundingBox())!.y;
    await patch(page, { 'sub:ok2': { state: 'failed' } });
    await expect.poll(() => rows(group)).toEqual(['a', 'b', 'ok2']);
    await page.evaluate(({ id, item }) => {
      const host = window as any;
      const conversation = host.__acpTest.conversations.find((entry: any) => entry.id === id);
      host.__seq += 1;
      host.__acpSessionState(id, { timeline: [...conversation.timeline, item], seq: host.__seq });
    }, { id: await shownConversation(page), item: member('new', { title: '新项', state: 'requires_action' }) });
    await expect.poll(() => rows(group)).toEqual(['a', 'b', 'ok2', 'new']);
    expect((await layout(group)).slice(0, 2)).toEqual(before);
    expect((await line.boundingBox())!.y).toBe(lineTop);
    await page.mouse.move(2, 2);
    await expect.poll(() => rows(group)).toEqual(['new', 'ok2', 'a', 'b']);
  });
});

test('R16: opened rows keep or regain their place, and a pointer that left the window holds nothing', async ({ page }) => {
  await test.step('R16: a once opened member hidden in the completed line comes out when it waits or fails', async () => {
    for (const state of ['requires_action', 'failed']) {
      const group = await open(page, [user('u1', '并行处理'), ...running('run'), member('ok', { ...settled, title: '完成项' })]);
      const line = group.locator('[data-acp-subagent-done-toggle]');
      await line.click();
      await toggleOf(group, 'ok').click();
      await line.click();
      await page.mouse.move(2, 2);
      expect(await rows(group)).toEqual(['run']);
      await patch(page, { 'sub:ok': { state } });
      await expect.poll(() => rows(group)).toEqual(['ok', 'run']);
      await expect(line).toHaveCount(0);
    }
  });
  await test.step('R16: an opened row keeps its group until it is closed', async () => {
    const group = await open(page, [user('u1', '并行处理'), ...running('a', 'c')]);
    await toggleOf(group, 'c').click();
    await page.mouse.move(2, 2);
    await patch(page, { 'sub:c': { state: 'failed' } });
    await expect(group.locator('[data-acp-subagent="c"]')).toHaveAttribute('data-subagent-status', 'failed');
    expect(await rows(group)).toEqual(['a', 'c']);
    await toggleOf(group, 'c').click();
    await page.mouse.move(2, 2);
    await expect.poll(() => rows(group)).toEqual(['c', 'a']);
  });
  await test.step('R16: a pointer that left the window does not hold the list', async () => {
    const group = await open(page, [user('u1', '并行处理'), ...running('a', 'b', 'c')]);
    await toggleOf(group, 'b').hover();
    await patch(page, { 'sub:a': settled });
    await expect(group.locator('[data-acp-subagent="a"]')).toHaveAttribute('data-subagent-status', 'done');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect.poll(() => rows(group)).toEqual(['b', 'c']);
  });
});

/* What a click leaves behind must not hold the list; what the keyboard focuses must. */

const RESULT = '{"summary":"已核对","concerns":["RAW"]}';
const mixed = () => [user('u1', '并行处理'), member('a', { title: '任务 a' }), member('b', { title: '任务 b', summary: RESULT }), ...running('c', 'd'), member('ok', { ...settled, title: '完成项' })];
const changes = { 'sub:a': settled, 'sub:d': { state: 'failed' }, 'sub:ok': { state: 'requires_action' } };
const inspectOf = (group: Locator, id: string) => group.locator(`[data-acp-subagent-inspect="${id}"]`);

test('the subagent picker keeps the current result on screen, searchable and focused as tasks finish', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 480 });
  const tasks = Array.from({ length: 18 }, (_, index) => member('task-' + index, {
    title: '检查多个工作目录和不同配置下的界面布局 ' + (index + 1),
    summary: '结果 ' + (index + 1) + ' 可供检查',
    model: 'model-with-a-very-long-name'.repeat(5),
    workspace: 'C:/work/' + 'folder/'.repeat(25),
  }));
  const group = await open(page, [user('u1', '并行检查'), ...tasks]);
  await inspectOf(group, 'task-0').click();
  const drawer = page.locator('[data-acp-inspector]');
  const detail = drawer.locator('[data-acp-subagent-inspector]');
  await page.locator('[data-acp-inspector-resizer]').press('Home');
  await expect(detail.getByText('结果 1 可供检查', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(drawer.getByRole('button', { name: /^关闭/ })).toHaveCount(1);
  const picker = detail.locator('[data-acp-subagent-switcher] [data-select-trigger]');
  await expect(picker).toHaveAccessibleName(/切换子任务.*布局 1/);
  await expect(detail.locator('[data-work-cancel]')).toBeInViewport({ ratio: 1 });
  await picker.press('Enter');
  const search = page.locator('[data-select-panel] input');
  await expect(search).toBeFocused();
  await patch(page, { 'sub:task-0': settled });
  await expect(detail).toContainText('已完成');
  await expect(search).toBeFocused();
  await search.fill('布局 17');
  await expect(page.getByRole('option')).toHaveCount(1);
  await search.press('Enter');
  await expect(detail).toHaveAttribute('data-selected-subagent', 'task-16');
  await expect(picker).toBeFocused();
  await expect(detail.getByText('结果 17 可供检查', { exact: true })).toBeInViewport({ ratio: 1 });
  const facts = detail.locator('[data-acp-subagent-facts]');
  await expect(facts.locator('[data-acp-subagent-fact="model"]')).toBeHidden();
  await facts.locator('summary').press('Enter');
  await expect(facts.locator('[data-acp-subagent-fact="model"]')).toContainText('model-with');
  await expect(facts.locator('[data-acp-subagent-fact="workspace"]')).toBeVisible();
  expect(await detail.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await drawer.locator('[data-acp-inspector-close]').click();
  await expect(detail).toHaveCount(0);
});
const rawOf = (group: Locator, id: string) => group.locator(`[data-acp-subagent="${id}"] [data-acp-subagent-raw] button`);
const away = (page: Page) => page.mouse.move(2, 2);

/** Waiting and failed first, completed folded, and stop reaches the row it is drawn on. */
async function expectSettled(page: Page, group: Locator, press: (target: Locator) => Promise<void> = (target) => target.click()) {
  await expect.poll(() => rows(group)).toEqual(['ok', 'd', 'b', 'c']);
  await expect(group.locator('[data-acp-subagent-done-toggle="1"]')).toHaveAttribute('aria-expanded', 'false');
  const earlier = await cancels(page);
  await press(stop(group, 'c'));
  await expect.poll(() => cancels(page)).toEqual([...earlier, 'c']);
}

/** Every row keeps its place although all of `changes` arrived. */
async function expectHeld(page: Page, group: Locator) {
  const before = await layout(group);
  await patch(page, changes);
  await expect(group.locator('[data-acp-subagent="d"]')).toHaveAttribute('data-subagent-status', 'failed');
  expect((await layout(group)).slice(0, before.length)).toEqual(before);
}

/** The list follows its members at once, although the focus is still on a clicked control. */
async function expectNotHeld(page: Page, group: Locator) {
  await expect(toggleOf(group, 'c')).toBeFocused();
  await patch(page, changes);
  // 'b' and 'c' were opened or are running and keep their order below what needs the reader.
  await expect.poll(() => rows(group)).toEqual(['ok', 'd', 'b', 'c']);
}

const clicks: Record<string, (group: Locator) => Promise<void>> = {
  expand: (group) => toggleOf(group, 'b').click(),
  'expand and collapse': async (group) => { await toggleOf(group, 'b').click(); await toggleOf(group, 'b').click(); },
  details: async (group) => { await group.locator('[data-acp-subagent="b"]').hover(); await inspectOf(group, 'b').click(); },
  'show original': async (group) => { await toggleOf(group, 'b').click(); await rawOf(group, 'b').click(); },
  stop: (group) => stop(group, 'b').click(),
};
test('R16: after a click on a row, its details, its original text or stop the list settles once the pointer left', async ({ page }) => {
  for (const [name, act] of Object.entries(clicks)) await test.step(name, async () => {
    const group = await open(page, mixed());
    await act(group);
    await away(page);
    await patch(page, changes);
    await expectSettled(page, group);
    expect(await cancels(page)).toEqual(name === 'stop' ? ['b', 'c'] : ['c']);
  });
});

test('R16: what the keyboard focuses holds the list, what a click leaves behind does not', async ({ page }) => {
  await test.step('R16: a click on what the keyboard had focused hands the list to the pointer', async () => {
    const group = await open(page, mixed());
    await away(page);
    await toggleOf(group, 'b').focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(stop(group, 'b')).toBeFocused();
    await stop(group, 'b').click();
    await expectHeld(page, group);
    await away(page);
    await expectSettled(page, group);
    expect(await cancels(page)).toEqual(['b', 'c']);
  });
  await test.step('R16: going on with the keyboard after a click holds the list until focus leaves', async () => {
    const group = await open(page, mixed());
    await toggleOf(group, 'b').click();
    await away(page);
    await page.keyboard.press('Tab');
    await expect(inspectOf(group, 'b')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(stop(group, 'b')).toBeFocused();
    await expectHeld(page, group);
    await page.keyboard.press('Enter');
    expect(await cancels(page)).toEqual(['b']);
    await stop(group, 'b').evaluate((node) => (node as HTMLElement).blur());
    await expectSettled(page, group);
  });
  await test.step('R16: a key pressed on a clicked control holds the list as well', async () => {
    const group = await open(page, mixed());
    await toggleOf(group, 'b').click();
    await away(page);
    await page.keyboard.press('Enter');
    await expect(group.locator('[data-acp-subagent="b"]')).not.toHaveAttribute('data-open', 'true');
    await expectHeld(page, group);
    await toggleOf(group, 'b').evaluate((node) => (node as HTMLElement).blur());
    await expectSettled(page, group);
  });
  await test.step('R16: scrolling keys on a clicked control do not hold the list; in the original text they do', async () => {
    const group = await open(page, mixed());
    await toggleOf(group, 'b').click();
    await rawOf(group, 'b').click();
    await toggleOf(group, 'c').click();
    await toggleOf(group, 'c').click();
    await away(page);
    for (const key of ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown']) await page.keyboard.press(key);
    await expectNotHeld(page, group);
  });
  await test.step('R16: reading the original text by key holds the list', async () => {
    const group = await open(page, mixed());
    await toggleOf(group, 'b').click();
    await rawOf(group, 'b').click();
    await group.locator('[data-acp-subagent="b"] [data-acp-subagent-raw] pre').click();
    await away(page);
    await page.keyboard.press('ArrowDown');
    await expectHeld(page, group);
  });
});

test('R16: unnamed members keep the numbers of the list once the round folded into its process', async ({ page }) => {
  const group = await open(page, [user('u1', '并行处理'), member('n1'), member('x', { title: '有名称' }), member('n2')]);
  await expect(group.locator('[data-acp-subagent="n2"]')).toHaveAccessibleName('子任务 3');
  await page.evaluate((done) => {
    const conversation = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    const timeline = conversation.timeline.map((item: any) => (item.kind === 'subagent' ? { ...item, ...done } : item));
    (window as any).__acpSessionState('a1', { state: 'ready', seq: 99, timeline: [...timeline, { kind: 'turn', id: 'end', turnId: 'turn-1', reason: 'end_turn' }] });
  }, settled);
  const process = page.locator('[data-acp-body="a1"] [data-acp-process]');
  await process.locator('button[aria-expanded]').first().click();
  await expect(process.locator('[data-acp-subagent="n1"]')).toHaveAccessibleName('子任务 1');
  await expect(process.locator('[data-acp-subagent="x"]')).toHaveAccessibleName('有名称');
  await expect(process.locator('[data-acp-subagent="n2"]')).toHaveAccessibleName('子任务 3');
});

test('R16: the list settles beside the inspector, after the window comes back and after a focused element is gone', async ({ page }) => {
  await test.step('R16: the list settles while the inspector is used and after it closed', async () => {
    const group = await open(page, mixed());
    await group.locator('[data-acp-subagent="b"]').hover();
    await inspectOf(group, 'b').click();
    const inspector = page.locator('[data-acp-subagent-inspector]');
    await inspector.hover();
    await patch(page, { 'sub:a': settled, 'sub:d': { state: 'failed' } });
    await expect.poll(() => rows(group)).toEqual(['d', 'b', 'c']);
    await page.getByRole('button', { name: '关闭子任务详情' }).click();
    await expect(inspector).toHaveCount(0);
    await away(page);
    await patch(page, { 'sub:ok': { state: 'requires_action' } });
    await expectSettled(page, group);
  });
  await test.step('R16: a window that comes back does not turn a click into keyboard focus', async () => {
    const group = await open(page, mixed());
    await stop(group, 'b').click();
    await windowLeaves(page);
    await away(page);
    await windowReturns(page);
    await expect(stop(group, 'b')).toBeFocused();
    await patch(page, changes);
    await expectSettled(page, group);
    expect(await cancels(page)).toEqual(['b', 'c']);
  });
  await test.step('R16: keyboard focus holds the list again when the window comes back', async () => {
    const group = await open(page, mixed());
    await away(page);
    await toggleOf(group, 'b').focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await windowLeaves(page);
    await windowReturns(page);
    await expectHeld(page, group);
    await page.keyboard.press('Enter');
    expect(await cancels(page)).toEqual(['b']);
    await stop(group, 'b').evaluate((node) => (node as HTMLElement).blur());
    await expectSettled(page, group);
  });
  await test.step('R16: focus lost with a removed element does not hold the list', async () => {
    for (const input of ['pointer', 'keyboard'] as const) await test.step(input, async () => {
      const group = await open(page, mixed());
      await toggleOf(group, 'b').click();
      if (input === 'pointer') await rawOf(group, 'b').click();
      await away(page);
      if (input === 'keyboard') {
        await rawOf(group, 'b').focus();
        await page.keyboard.press('Enter');
      }
      await expect(rawOf(group, 'b')).toBeFocused();
      // Without anything left out of the readable text the control goes away.
      await patch(page, { 'sub:b': { summary: '已核对' } });
      await expect(rawOf(group, 'b')).toHaveCount(0);
      await patch(page, changes);
      await expectSettled(page, group);
    });
  });
});

/** The window goes inactive and returns: the element keeps the document's focus throughout. */
const windowLeaves = (page: Page) => page.evaluate(() => {
  window.dispatchEvent(new Event('blur'));
  document.activeElement!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
});
const windowReturns = (page: Page) => page.evaluate(() => {
  window.dispatchEvent(new Event('focus'));
  document.activeElement!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
});

test.describe('without hover', () => {
  test.use({ hasTouch: true, isMobile: true });
  test('R16: without hover the details icon always shows, and a tap does not hold the list', freshPage('touch context options'), async ({ page }) => {
    await test.step('R16: the details icon always shows', async () => {
      const group = await open(page, [user('u1', '并行处理'), member('a', { title: '任务 a' }), member('b', { title: '任务 b' })]);
      expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true);
      await expect(group.locator('[data-acp-subagent-inspect="a"]')).toHaveCSS('opacity', '1');
      await expect(stop(group, 'a')).toHaveCSS('opacity', '1');
    });
    await test.step('R16: a tap does not hold the list for good', async () => {
      const group = await open(page, [user('u1', '并行处理'), ...running('a', 'b', 'c')]);
      await toggleOf(group, 'b').tap();
      await expect(group.locator('[data-acp-subagent="b"]')).toHaveAttribute('data-open', 'true');
      await patch(page, { 'sub:a': settled });
      await expect.poll(() => rows(group)).toEqual(['b', 'c']);
    });
  });

  const taps: Record<string, (group: Locator) => Promise<void>> = {
    expand: (group) => toggleOf(group, 'b').tap(),
    'show original': async (group) => { await toggleOf(group, 'b').tap(); await rawOf(group, 'b').tap(); },
    stop: (group) => stop(group, 'b').tap(),
  };
  test('R16: after a tap on a row, its original text or stop the list settles', freshPage('touch context options'), async ({ page }) => {
    for (const [name, act] of Object.entries(taps)) await test.step(name, async () => {
      const group = await open(page, mixed());
      await act(group);
      await patch(page, changes);
      await expectSettled(page, group, (target) => target.tap());
      expect(await cancels(page)).toEqual(name === 'stop' ? ['b', 'c'] : ['c']);
    });
  });
});

test('R16: members that settle or move above the reader leave the reading place alone', async ({ page }) => {
  const filler = (from: number, count: number) => Array.from({ length: count }, (_, index) => [
    user(`u-${from + index}`, `提问 ${from + index}`, `turn-${from + index}`),
    agentMessage(`a-${from + index}`, `第 ${from + index} 段。`.repeat(60), { turnId: `turn-${from + index}` }),
  ]).flat();
  const members = Array.from({ length: 14 }, (_, index) => member(`m${index}`, { title: `任务 ${index}`, turnId: 'turn-50' }));
  // The round after it is open, so the group's members keep the states they report.
  const group = await open(page, [...filler(0, 50), user('u-50', '并行处理', 'turn-50'), ...members, ...filler(51, 12)]);
  const log = page.locator('[data-acp-body="a1"]').getByRole('log');
  const still = () => log.evaluate((el) => new Promise<void>((resolve) => {
    let last = ''; let count = 0;
    const step = () => {
      const now = `${el.scrollTop}:${el.scrollHeight}`;
      count = now === last ? count + 1 : 0; last = now;
      if (count >= 6) resolve(); else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }));
  /** Scrolls until the element's top is `at` px below the log's; upwards while it is not drawn. */
  const place = async (selector: string, at: number) => {
    for (let turn = 0; turn < 40; turn += 1) {
      const gap = await log.evaluate((el, target) => {
        const node = el.querySelector(target.selector);
        const gapNow = node ? Math.round(node.getBoundingClientRect().top - el.getBoundingClientRect().top - target.at) : -400;
        el.scrollTop += gapNow;
        return gapNow;
      }, { selector, at });
      await still();
      if (Math.abs(gap) <= 1) return;
    }
    throw new Error(`${selector} did not settle`);
  };
  const top = (selector: string) => log.evaluate((el, target) => el.querySelector(target)!.getBoundingClientRect().top, selector);
  const box = (await log.boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + box.height - 4);
  await page.mouse.wheel(0, -200);
  await still();

  // Entirely above the view: four rows fold, what is read stays.
  await place('[data-item-id="a-51"]', -20);
  let before = await top('[data-item-id="a-52"]');
  await patch(page, { 'sub:m1': settled, 'sub:m2': settled, 'sub:m3': settled, 'sub:m4': settled });
  await still();
  expect(Math.abs(await top('[data-item-id="a-52"]') - before)).toBeLessThanOrEqual(1.5);

  // Across the top edge: rows above the edge fold; the row being read stays.
  await place('[data-acp-subagent="m9"]', 6);
  before = await top('[data-acp-subagent="m10"]');
  await patch(page, { 'sub:m5': settled, 'sub:m6': settled });
  await expect(group.locator('[data-acp-subagent-done-toggle="6"]')).toBeAttached();
  await still();
  expect(Math.abs(await top('[data-acp-subagent="m10"]') - before)).toBeLessThanOrEqual(1.5);

  // The row at the edge itself fails and moves to the head of the list: the view does not follow it.
  await place('[data-acp-subagent="m9"]', 6);
  const scroll = await log.evaluate((el) => el.scrollTop);
  await patch(page, { 'sub:m9': { state: 'failed' } });
  await expect.poll(async () => (await rows(group))[0]).toBe('m9');
  await still();
  expect(Math.abs(await log.evaluate((el) => el.scrollTop) - scroll)).toBeLessThanOrEqual(30);
});

test('R16: 1360px and 720px show the list without overflow', async ({ page }) => {
  const group = await open(page, [user('u1', '并行处理'), ...fourteen(), member('bad', { title: '集成测试', state: 'failed', summary: '连接超时' })]);
  await group.locator('[data-acp-subagent-done-toggle]').click();
  for (const width of [1360, 720]) {
    await page.setViewportSize({ width, height: 780 });
    await expect.poll(() => group.evaluate((el) => {
      const root = document.documentElement;
      const edge = el.getBoundingClientRect().right;
      return {
        sideways: root.scrollWidth - root.clientWidth > 0,
        spill: [...el.querySelectorAll('button')].filter((node) => node.getBoundingClientRect().right > edge + 0.5).length,
        // Every title keeps enough room to be told apart.
        readable: [...el.querySelectorAll('[data-grouped] strong')].every((node) => node.clientWidth / Math.min(node.scrollWidth, 160) >= 0.95),
      };
    }), `${width}px`).toEqual({ sideways: false, spill: 0, readable: true });
  }
});
