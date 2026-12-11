import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installAcpMock, openWorkbench, snapshot } from './acpMock';

/**
 * A long conversation (R13): thousands of entries render only the rows near the
 * viewport, while following, reading back, find, locate, folding and a hidden pane
 * behave as they do in a short one. Everything runs on the synthetic host in
 * acpMock.ts; no CLI or model is involved. The timeline renders a conversation whole up
 * to FULL_RENDER_MAX_SEGMENTS (80) segments; every conversation here is well above that,
 * except the one that grows across it.
 */

const FULL_RENDER_MAX_SEGMENTS = 80;

type Item = Record<string, unknown>;

/** One finished round: prompt, a thought and a command folded into its process, a
 *  Markdown reply and the turn's end. Four segments. */
function round(index: number, extra: { open?: boolean } = {}): Item[] {
  const turnId = `turn-${index}`;
  const message = (id: string, role: string, text: string) => ({ kind: 'message', id, role, text, truncated: false, turnId, subagent: null });
  const items: Item[] = [
    message(`u${index}`, 'user', index === 1 ? '最早的问题：请检查 alpha-marker-first 的配置。' : `第 ${index} 轮：请继续检查模块 ${index} 的样式与测试。`),
    message(`th${index}`, 'thought', `先读模块 ${index} 的样式定义，再跑一次检查。`),
    { kind: 'tool', id: `tool:x${index}`, callId: `x${index}`, title: `npm run check -- module-${index}`, toolKind: 'execute', status: 'completed', content: [], locations: [], rawInput: null, turnId, subagent: null, permission: null },
    message(`a${index}`, 'agent', `### 模块 ${index}\n\n检查通过。改动集中在两处：\n\n- 间距改用令牌相加\n- 删除写死的像素值\n\n下一步可以继续处理模块 ${index + 1}。`),
  ];
  if (!extra.open) items.push({ kind: 'turn', id: `${turnId}-end`, turnId, reason: 'end_turn' });
  return items;
}

function rounds(count: number, from = 1): Item[] {
  return Array.from({ length: count }, (_, index) => round(from + index)).flat();
}

const send = (page: Page, event: Record<string, unknown>) => page.evaluate((value) => (window as any).__acpEvent(value), event);
const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const rowsOf = (panel: Locator) => panel.locator('[role="log"] [data-acp-row]');
const distance = (log: Locator) => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);

/** The viewport-relative top of a row, or null when it is not rendered. */
const topOf = (panel: Locator, key: string) => panel.evaluate((node, key) => {
  const row = [...node.querySelectorAll<HTMLElement>('[data-acp-row]')].find((element) => element.dataset.acpRow === key);
  const log = node.querySelector<HTMLElement>('[role="log"]');
  return row && log ? row.getBoundingClientRect().top - log.getBoundingClientRect().top : null;
}, key);

/** Scrolls the timeline to a fraction of its height and waits for it to settle. */
async function scrollToFraction(page: Page, log: Locator, fraction: number) {
  await log.evaluate((node, fraction) => {
    node.scrollTop = (node.scrollHeight - node.clientHeight) * fraction;
    node.dispatchEvent(new Event('scroll'));
  }, fraction);
  // Rows render, are measured and settle; the virtualizer's scrolling state resets.
  await page.waitForTimeout(400);
}

/** The first row whose top is inside the viewport (below its top edge). */
const firstVisibleRow = (panel: Locator) => panel.evaluate((node) => {
  const log = node.querySelector<HTMLElement>('[role="log"]')!;
  const top = log.getBoundingClientRect().top;
  const row = [...node.querySelectorAll<HTMLElement>('[data-acp-row]')].find((element) => element.getBoundingClientRect().top >= top + 4);
  return row?.dataset.acpRow ?? null;
});

test('the rendered rows stay about the same when the conversation doubles, and a hidden pane renders none', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', timeline: rounds(250) as any }),
      snapshot({ id: 'a2', timeline: rounds(500) as any }),
    ],
  });
  await openWorkbench(page);
  const one = panelOf(page, 'a1');
  const two = panelOf(page, 'a2');
  await expect(one.locator('[data-item-id="a250"]')).toBeVisible();
  await expect(one.getByRole('log')).toHaveCount(1);
  await expect.poll(() => distance(one.getByRole('log'))).toBeLessThanOrEqual(2);
  const single = await rowsOf(one).count();
  const singleItems = await one.locator('[role="log"] [data-item-id]').count();
  // A hidden pane renders no rows.
  await expect(rowsOf(two)).toHaveCount(0);

  await page.locator('[data-session-id="a2"]').first().click();
  await expect(two.locator('[data-item-id="a500"]')).toBeVisible();
  await expect.poll(() => distance(two.getByRole('log'))).toBeLessThanOrEqual(2);
  const double = await rowsOf(two).count();
  const doubleItems = await two.locator('[role="log"] [data-item-id]').count();
  await expect(rowsOf(one)).toHaveCount(0);

  // 1000 and 2000 segments: a few dozen rows either way.
  expect(single).toBeLessThan(60);
  expect(double).toBeLessThan(60);
  expect(Math.abs(double - single)).toBeLessThanOrEqual(Math.max(4, single * 0.25));
  expect(Math.abs(doubleItems - singleItems)).toBeLessThanOrEqual(Math.max(6, singleItems * 0.25));
  // The log keeps its role and announces only while following.
  await expect(two.getByRole('log')).toHaveAttribute('aria-live', 'polite');
});

test('finding text in the earliest message jumps to it and highlights it', async ({ page }) => {
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', timeline: rounds(300) as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-item-id="a300"]')).toBeVisible();
  const first = panel.locator('[data-item-id="u1"]');
  await expect(first).toHaveCount(0);

  await page.keyboard.press(`${mod}+Shift+F`);
  const stage = page.getByRole('region', { name: '当前会话' });
  await stage.getByRole('searchbox', { name: '在对话内容中查找…', exact: true }).fill('alpha-marker-first');
  await expect(stage.getByRole('search')).toContainText('1 / 1');
  await expect(first).toHaveAttribute('data-find-hit', 'active');
  await expect(first.locator('mark')).toHaveText('alpha-marker-first');
  await expect(first.locator('mark')).toBeInViewport();
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
});

test('locating a waiting card at the top that is not rendered brings it into view and the keyboard answers it', async ({ page }) => {
  const access = { kind: 'access', id: 'access-top', accessKind: 'read', path: 'D:/outside/top.md', detail: null, decision: 'pending', requestId: 'access-top-request', diff: null, turnId: 'turn-1', subagent: null, userPath: null };
  const timeline = [...round(1, { open: true }).slice(0, 3), access, ...round(1).slice(3), ...rounds(300, 2)];
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', state: 'waiting_permission', pending: ['access-top-request'], timeline: timeline as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-item-id="a301"]')).toBeVisible();
  // The timeline row 300 turns up is virtualized out of DOM, while the bottom Action Dock surfaces it immediately.
  const timelineRow = panel.locator('[role="log"] [data-item-id="access-top"]');
  await expect(timelineRow).toHaveCount(0);

  const dock = panel.locator('[data-acp-ask-dock="expanded"]');
  const card = dock.getByRole('group', { name: '需要你的审批：读取会话目录外的文件' });
  await expect(card).toBeVisible();
  await expect(card).toContainText('D:/outside/top.md');

  // "View context" scrolls the virtualized timeline straight to the unrendered item at turn 1.
  await dock.locator('[data-acp-ask-context]').click();
  await expect(timelineRow).toBeInViewport();

  await card.getByRole('button', { name: '允许一次' }).focus();
  await expect(card.getByRole('button', { name: '允许一次' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(card.getByRole('button', { name: '本会话都允许读取' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.accessAnswers)).toEqual([['a1', 'access-top-request', 'session']]);
});

test('reading back is not interrupted by streaming, and "back to latest" follows again', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', state: 'running', timeline: [...rounds(300), ...round(301, { open: true }).slice(0, 1)] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="u301"]')).toBeVisible();
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);

  // Following: streamed text keeps the bottom in view.
  let seq = 2;
  const chunk = (text: string) => send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'live', role: 'agent', text, truncated: false, turnId: 'turn-301', subagent: null });
  for (let index = 0; index < 4; index += 1) await chunk(`流式片段 ${index}，继续输出更多内容。\n\n`);
  await expect(panel.locator('[data-item-id="live"]')).toContainText('流式片段 3');
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);

  // Reading back in the middle: new output moves nothing.
  await scrollToFraction(page, log, 0.4);
  const jump = panel.locator('[data-acp-jump]');
  await expect(jump).toBeVisible();
  const key = await firstVisibleRow(panel);
  expect(key).not.toBeNull();
  const before = await topOf(panel, key!);
  const scrollBefore = await log.evaluate((node) => node.scrollTop);
  for (let index = 0; index < 8; index += 1) await chunk(`阅读期间的输出 ${index}。\n\n`.repeat(3));
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'tool', call: { id: 'tool:late', callId: 'late', title: '新工具', toolKind: 'read', status: 'in_progress', content: [], locations: [], rawInput: null, turnId: 'turn-301', subagent: null, permission: null } });
  await expect(jump).toContainText('1');
  await page.waitForTimeout(200);
  expect(Math.abs((await topOf(panel, key!))! - before!)).toBeLessThanOrEqual(1);
  expect(Math.abs((await log.evaluate((node) => node.scrollTop)) - scrollBefore)).toBeLessThanOrEqual(1);

  await jump.click();
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);
  await expect(jump).toHaveCount(0);
  await expect(panel.locator('[data-item-id="live"]')).toBeInViewport();
  await chunk('最后一段。'.repeat(30));
  await expect(panel.locator('[data-item-id="live"]')).toContainText('最后一段。');
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);
});

test('opening or folding a segment above the viewport keeps the reading position', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', timeline: rounds(300) as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="a300"]')).toBeVisible();
  await scrollToFraction(page, log, 0.5);
  const key = await firstVisibleRow(panel);
  expect(key).not.toBeNull();
  const before = await topOf(panel, key!);

  // A folded process rendered above the viewport (overscan), not visible to the reader.
  const above = await panel.evaluate((node) => {
    const log = node.querySelector<HTMLElement>('[role="log"]')!;
    const top = log.getBoundingClientRect().top;
    const processes = [...node.querySelectorAll<HTMLElement>('[data-acp-process]')].filter((element) => element.getBoundingClientRect().bottom < top);
    return processes.at(-1)?.dataset.acpProcess ?? null;
  });
  expect(above).not.toBeNull();
  const toggle = panel.locator(`[data-acp-process="${above}"] [class*="processHead"] > button[aria-expanded]`);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.evaluate((node: HTMLElement) => node.click());
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await page.waitForTimeout(200);
  expect(Math.abs((await topOf(panel, key!))! - before!)).toBeLessThanOrEqual(1);
  await toggle.evaluate((node: HTMLElement) => node.click());
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.waitForTimeout(200);
  expect(Math.abs((await topOf(panel, key!))! - before!)).toBeLessThanOrEqual(1);
});

test('a hidden pane comes back at the same reading position with the same segments open', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', timeline: rounds(300) as any }),
      snapshot({ id: 'a2', timeline: rounds(3) as any }),
    ],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="a300"]')).toBeVisible();
  await scrollToFraction(page, log, 0.3);

  // Open a process and a thought inside it that the reader can see.
  const process = await panel.evaluate((node) => {
    const log = node.querySelector<HTMLElement>('[role="log"]')!;
    const box = log.getBoundingClientRect();
    const visible = [...node.querySelectorAll<HTMLElement>('[data-acp-process]')].find((element) => {
      const rect = element.getBoundingClientRect();
      return rect.top >= box.top + 4 && rect.bottom <= box.bottom - 40;
    });
    return visible?.dataset.acpProcess ?? null;
  });
  expect(process).not.toBeNull();
  const section = panel.locator(`[data-acp-process="${process}"]`);
  await section.locator('[class*="processHead"] > button[aria-expanded]').click();
  await expect(section.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'true');
  const thought = section.locator('[data-step="thought"]');
  await thought.locator('button[aria-expanded]').click();
  await expect(thought).toHaveAttribute('data-open', 'true');
  await page.waitForTimeout(300);
  const key = await firstVisibleRow(panel);
  const before = await topOf(panel, key!);

  await page.locator('[data-session-id="a2"]').first().click();
  await expect(panelOf(page, 'a2')).toBeVisible();
  await expect(panel).toBeHidden();
  await expect(rowsOf(panel)).toHaveCount(0);

  await page.locator('[data-session-id="a1"]').first().click();
  await expect(panel).toBeVisible();
  await expect(section.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'true');
  await expect(thought).toHaveAttribute('data-open', 'true');
  await expect.poll(async () => Math.abs(((await topOf(panel, key!)) ?? 1e6) - before!)).toBeLessThanOrEqual(2);
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
});

test('growing past the full-render limit keeps the reading position and what was open', async ({ page }) => {
  // 19 finished rounds (76 segments), then a running one: prompt, process and reply (79).
  const timeline = [...rounds(19), ...round(20, { open: true })];
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', state: 'running', timeline: timeline as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="a20"]')).toBeVisible();
  await expect(rowsOf(panel)).toHaveCount(FULL_RENDER_MAX_SEGMENTS - 1);

  await scrollToFraction(page, log, 0.45);
  const process = await panel.evaluate((node) => {
    const log = node.querySelector<HTMLElement>('[role="log"]')!;
    const box = log.getBoundingClientRect();
    const visible = [...node.querySelectorAll<HTMLElement>('[data-acp-process]')].find((element) => {
      const rect = element.getBoundingClientRect();
      return rect.top >= box.top + 4 && rect.bottom <= box.bottom - 40;
    });
    return visible?.dataset.acpProcess ?? null;
  });
  expect(process).not.toBeNull();
  const toggle = panel.locator(`[data-acp-process="${process}"] [class*="processHead"] > button[aria-expanded]`);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await page.waitForTimeout(300);
  const key = await firstVisibleRow(panel);
  const before = await topOf(panel, key!);

  // The turn ends and two more rounds arrive: 79 → 87 segments.
  let seq = 2;
  const item = (value: Item) => send(page, { sessionId: 'a1', seq: seq++, kind: 'item', item: value });
  await item({ kind: 'turn', id: 'turn-20-end', turnId: 'turn-20', reason: 'end_turn' });
  for (const value of [...round(21), ...round(22).slice(0, 3)]) await item(value);
  await expect(panel.locator('[data-item-id="u22"]')).toHaveCount(0);
  await expect.poll(() => rowsOf(panel).count()).toBeLessThan(FULL_RENDER_MAX_SEGMENTS);
  await page.waitForTimeout(200);
  expect(Math.abs((await topOf(panel, key!))! - before!)).toBeLessThanOrEqual(4);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  // Back to latest reaches the new rounds.
  await panel.locator('[data-acp-jump]').click();
  await expect(panel.locator('[data-item-id="u22"]')).toBeInViewport();
});

test('a single turn editing 300 files keeps DOM bounded, filters changed files and jumps to any edit step', async ({ page }) => {
  const edits: Item[] = Array.from({ length: 300 }, (_, index) => {
    const num = String(index + 1).padStart(3, '0');
    const path = `C:/work/src/batch/file-${num}.ts`;
    return {
      kind: 'tool',
      id: `tool:edit-${index + 1}`,
      callId: `edit-${index + 1}`,
      title: `编辑 src/batch/file-${num}.ts`,
      toolKind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path, oldText: `export const v = ${index};\n`, newText: `export const v = ${index + 1};\n`, truncated: false }],
      locations: [{ path, line: 1 }],
      rawInput: null,
      turnId: 'turn-bulk',
      subagent: null,
      permission: null,
    };
  });
  const timeline: Item[] = [
    { kind: 'message', id: 'u-bulk', role: 'user', text: '批量更新 300 个模块文件。', truncated: false, turnId: 'turn-bulk', subagent: null },
    ...edits,
    { kind: 'message', id: 'a-bulk', role: 'agent', text: '已批量更新全部 300 个文件。', truncated: false, turnId: 'turn-bulk', subagent: null },
    { kind: 'turn', id: 'turn-bulk-end', turnId: 'turn-bulk', reason: 'end_turn' },
  ];
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', state: 'ready', directory: 'C:/work', lastTurnReason: 'end_turn', timeline: timeline as any })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const work = panel.locator('[data-acp-process]');
  const toggle = work.locator('[class*="processHead"] > button[aria-expanded]');
  await expect(toggle).toContainText('工作过程 · 300 步');
  // The compact changed-files link on the process header says the count once; the toggle line does not repeat it (R4).
  await expect(toggle).not.toContainText('改动 300 个文件');
  const filesLink = work.locator('[data-acp-process-files-link]');
  await expect(filesLink).toBeVisible();
  await expect(filesLink).toContainText('改动 300 个文件');

  // Opening a 300-edit turn renders only one page of steps.
  await toggle.click();
  await expect(work.locator('[data-item-id]')).toHaveCount(40);

  // Clicking the compact changed-files link opens the focused Diff overlay with search across all 300 files.
  await filesLink.click();
  const drawer = panel.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  const filter = drawer.locator('[data-acp-diff-drawer-filter]');
  await filter.fill('file-007');
  const matchRow = drawer.locator('[data-acp-diff-drawer-file="C:/work/src/batch/file-007.ts"]');
  await expect(matchRow).toBeVisible();
  await matchRow.click();
  await expect(drawer).toContainText('file-007.ts');

  // Locating an early file from the Diff overlay shifts the bounded step window around it without mounting all 300 steps.
  await drawer.locator('[data-acp-diff-drawer-locate]').click();
  await expect(drawer).toHaveCount(0);
  const targetStep = work.locator('[data-item-id="tool:edit-7"]');
  await expect(targetStep).toBeVisible();
  await expect(targetStep).toHaveAttribute('data-located', 'true');
  expect(await work.locator('[data-item-id]').count()).toBeLessThanOrEqual(45);
  await expect(work.locator('[data-acp-process-later]')).toBeVisible();

  // Returning to the latest steps restores the tail page, and paging earlier adds one batch.
  await work.locator('[data-acp-process-latest]').click();
  await expect(work.locator('[data-item-id="tool:edit-300"]')).toBeVisible();
  await expect(work.locator('[data-item-id]')).toHaveCount(40);
  await work.locator('[data-acp-process-earlier]').click();
  await expect(work.locator('[data-item-id]')).toHaveCount(80);
});

test('a collapsed turn with many failed edits hides failures behind the summary badge and keeps expanded failures folded by default', async ({ page }) => {
  const failedEdits: Item[] = Array.from({ length: 25 }, (_, index) => ({
    kind: 'tool',
    id: `tool:fail-${index + 1}`,
    callId: `fail-${index + 1}`,
    title: `编辑 src/f${index + 1}.ts`,
    toolKind: 'edit',
    status: 'failed',
    content: [{ type: 'text', text: `permission denied ${index + 1}`, truncated: false }],
    locations: [{ path: `C:/work/src/f${index + 1}.ts`, line: 1 }],
    rawInput: null,
    turnId: 'turn-fail',
    subagent: null,
    permission: null,
  }));
  const timeline: Item[] = [
    { kind: 'message', id: 'u-fail', role: 'user', text: '批量改 25 个文件', truncated: false, turnId: 'turn-fail', subagent: null },
    ...failedEdits,
    { kind: 'message', id: 'a-fail', role: 'agent', text: '部分写入失败。', truncated: false, turnId: 'turn-fail', subagent: null },
    { kind: 'turn', id: 'turn-fail-end', turnId: 'turn-fail', reason: 'end_turn' },
  ];
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', state: 'ready', directory: 'C:/work', lastTurnReason: 'end_turn', timeline: timeline as any })],
  });
  await openWorkbench(page);
  const work = panelOf(page).locator('[data-acp-process]');
  const toggle = work.locator('[class*="processHead"] > button[aria-expanded]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('25 个失败');
  // Collapsed process never leaks failed step cards outside the fold (R4).
  await expect(work.locator('[data-acp-process-failures]')).toHaveCount(0);
  await expect(work.locator('[data-item-id]')).toHaveCount(0);

  // Expanding reveals all 25 failed steps in compact collapsed rows; clicking one opens its detail.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(work.locator('[data-item-id]')).toHaveCount(25);
  await expect(work.locator('[data-open]')).toHaveCount(0);
  const firstFail = work.locator('[data-item-id="tool:fail-1"]');
  await firstFail.locator('button[aria-expanded]').click();
  await expect(firstFail).toHaveAttribute('data-open', 'true');
  await expect(firstFail).toContainText('permission denied 1');
});

/** The viewport-relative top of an item, or null when it is not rendered. */
const itemTop = (panel: Locator, id: string) => panel.evaluate((node, id) => {
  const item = node.querySelector<HTMLElement>(`[role="log"] [data-item-id="${CSS.escape(id)}"]`);
  const log = node.querySelector<HTMLElement>('[role="log"]');
  return item && log ? item.getBoundingClientRect().top - log.getBoundingClientRect().top : null;
}, id);

test('a reading position whose segment regrouped while the conversation was away comes back to the same item', async ({ page }) => {
  // R4: the interim reply is its own segment until the turn's tool call folds it into a
  // work process (`a41-note` → `process:a41-note`). The saved reading position follows
  // the item, not the old segment key: it never falls back to another place.
  const turnId = 'turn-41';
  const message = (id: string, role: string, text: string) => ({ kind: 'message', id, role, text, truncated: false, turnId, subagent: null });
  const plan = {
    kind: 'plan', id: 'plan:p41', planId: 'p41', turnId, subagent: null,
    entries: [{ content: '核对模块 41 的令牌', priority: 'high', status: 'in_progress' }],
    markdown: Array.from({ length: 90 }, (_, index) => `计划段落 ${index}：逐项核对模块 41 的令牌与测试。`).join('\n\n'),
  };
  const timeline = [...rounds(40), message('u41', 'user', '第 41 轮：继续检查。'), message('a41-note', 'agent', '锚点说明：先检查模块 41 的样式令牌，再决定是否继续。'), plan];
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', state: 'closed', endReason: 'exited', timeline: timeline as any }),
      snapshot({ id: 'a2', timeline: rounds(3) as any }),
    ],
  });
  await openWorkbench(page);
  await page.locator('[data-session-id="a1"]').first().click();
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="plan:p41"]')).toBeVisible();
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);

  // Read with the interim reply at the top of the viewport: scroll up until it is
  // rendered, then line it up.
  await expect.poll(() => log.evaluate((node) => {
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true, cancelable: true }));
    const row = node.querySelector<HTMLElement>('[data-acp-row="a41-note"]');
    const delta = row ? row.getBoundingClientRect().top - node.getBoundingClientRect().top - 2 : -node.clientHeight;
    if (Math.abs(delta) <= 2) return true;
    node.scrollTop += delta;
    node.dispatchEvent(new Event('scroll'));
    return false;
  }), { intervals: [150] }).toBe(true);
  await page.waitForTimeout(400);
  const before = await itemTop(panel, 'a41-note');
  expect(before).not.toBeNull();
  expect(Math.abs(before!)).toBeLessThanOrEqual(8);
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();

  // A closed conversation that is not selected is unmounted.
  await page.locator('[data-session-id="a2"]').first().click();
  await expect(panelOf(page, 'a2')).toBeVisible();
  await expect(panel).toHaveCount(0);
  // The host's own snapshot names the turn's tool call (still running when the agent
  // exited): the reply joins its process, which stays open as interrupted.
  const call = { kind: 'tool', id: 'tool:late', callId: 'late', title: 'npm run check -- module-41', toolKind: 'execute', status: 'in_progress', content: [], locations: [], rawInput: null, turnId, subagent: null, permission: null };
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', { timeline, seq: 2 }), [...timeline, call]);

  await page.locator('[data-session-id="a1"]').first().click();
  await expect(panel).toBeVisible();
  const note = panel.locator('[data-item-id="a41-note"]');
  await expect(note).toBeInViewport();
  await expect(note).toContainText('锚点说明');
  await expect(note.locator('xpath=ancestor::*[@data-acp-row][1]')).toHaveAttribute('data-acp-row', 'process:a41-note');
  await expect.poll(async () => Math.abs(((await itemTop(panel, 'a41-note')) ?? 1e6) - before!)).toBeLessThanOrEqual(80);
  expect(await log.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  // Later scroll events keep the item, not another place, as the reading position.
  await page.waitForTimeout(300);
  await expect(note).toBeInViewport();
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
});

test('an ended conversation unmounted while another is selected comes back at the same reading position', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', state: 'closed', endReason: 'exited', timeline: rounds(300) as any }),
      snapshot({ id: 'a2', timeline: rounds(3) as any }),
    ],
  });
  await openWorkbench(page);
  await page.locator('[data-session-id="a1"]').first().click();
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="a300"]')).toBeVisible();
  await scrollToFraction(page, log, 0.35);

  // Open a process in sight: its measured height is far from its folded estimate.
  const process = await panel.evaluate((node) => {
    const log = node.querySelector<HTMLElement>('[role="log"]')!;
    const box = log.getBoundingClientRect();
    const visible = [...node.querySelectorAll<HTMLElement>('[data-acp-process]')].find((element) => {
      const rect = element.getBoundingClientRect();
      return rect.top >= box.top + 4 && rect.bottom <= box.bottom - 40;
    });
    return visible?.dataset.acpProcess ?? null;
  });
  expect(process).not.toBeNull();
  const toggle = panel.locator(`[data-acp-process="${process}"] [class*="processHead"] > button[aria-expanded]`);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  // Read further down, below several measured rows.
  await log.evaluate((node) => {
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: 1, bubbles: true, cancelable: true }));
    node.scrollTop += Math.round(node.clientHeight * 0.6);
    node.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(400);
  const key = await firstVisibleRow(panel);
  expect(key).not.toBeNull();
  const before = await topOf(panel, key!);
  const text = await panel.locator(`[data-acp-row="${key}"]`).innerText();

  // An ended conversation that is not selected is unmounted.
  await page.locator('[data-session-id="a2"]').first().click();
  await expect(panelOf(page, 'a2')).toBeVisible();
  await expect(panel).toHaveCount(0);

  await page.locator('[data-session-id="a1"]').first().click();
  await expect(panel).toBeVisible();
  await expect.poll(async () => Math.abs(((await topOf(panel, key!)) ?? 1e6) - before!)).toBeLessThanOrEqual(2);
  expect(await panel.locator(`[data-acp-row="${key}"]`).innerText()).toBe(text);
  expect(await log.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
});

test('opening a step above the viewport while output streams keeps the reading position', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', state: 'running', timeline: [...rounds(300), ...round(301, { open: true }).slice(0, 1)] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="u301"]')).toBeVisible();
  let seq = 2;
  const chunk = (text: string) => send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'live', role: 'agent', text, truncated: false, turnId: 'turn-301', subagent: null });
  await chunk('开始输出。\n\n');
  await scrollToFraction(page, log, 0.5);
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
  const key = await firstVisibleRow(panel);
  expect(key).not.toBeNull();
  const before = await topOf(panel, key!);
  const scrollBefore = await log.evaluate((node) => node.scrollTop);
  expect(scrollBefore).toBeGreaterThan(0);

  // A folded process rendered above the viewport (overscan).
  const above = await panel.evaluate((node) => {
    const log = node.querySelector<HTMLElement>('[role="log"]')!;
    const top = log.getBoundingClientRect().top;
    const processes = [...node.querySelectorAll<HTMLElement>('[data-acp-process]')].filter((element) => element.getBoundingClientRect().bottom < top);
    return processes.at(-1)?.dataset.acpProcess ?? null;
  });
  expect(above).not.toBeNull();
  const toggle = panel.locator(`[data-acp-process="${above}"] [class*="processHead"] > button[aria-expanded]`);
  await chunk('阅读期间的输出。\n\n'.repeat(4));
  await toggle.evaluate((node: HTMLElement) => node.click());
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  // The opened process holds a step card; open it too while output keeps arriving.
  const step = panel.locator(`[data-acp-process="${above}"] [data-item-id^="tool:"]`).first();
  for (let index = 0; index < 6; index += 1) await chunk(`继续输出 ${index}。\n\n`.repeat(3));
  await step.locator('button[aria-expanded]').first().evaluate((node: HTMLElement) => node.click());
  for (let index = 0; index < 6; index += 1) await chunk(`更多输出 ${index}。\n\n`.repeat(3));
  // The streamed reply is below the viewport and not rendered: a deliberate window for
  // the output and the opened rows to settle.
  await page.waitForTimeout(300);
  expect(Math.abs((await topOf(panel, key!))! - before!)).toBeLessThanOrEqual(1);
  expect(await log.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
});
