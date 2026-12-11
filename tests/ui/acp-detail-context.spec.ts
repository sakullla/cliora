import type { Locator, Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot, toolItem } from './acpMock';

/**
 * R5 / ADR-5: a conversation's "show detailed process" switch (the More menu and
 * Ctrl+O) opens tool groups, processes, steps, thoughts and tool cards; off, the
 * timeline is what it always was. R7 / ADR-7: once the reported context usage reaches
 * 80%, one dismissible line above the input offers `/compact` (only where the agent
 * declared it) and the summary continuation. Synthetic IPC only.
 */

type Item = Record<string, unknown>;

const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const panelOf = (page: Page, id: string) => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const tabOf = (page: Page, id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`);
const bodyOf = (panel: Locator) => panel.locator('[data-acp-body]');

/** One finished round: prompt, a thought and a command folded into its process, a reply
 *  and the turn's end. */
function round(index: number): Item[] {
  const turnId = `turn-${index}`;
  const message = (id: string, role: string, text: string) => ({ kind: 'message', id, role, text, truncated: false, turnId, subagent: null });
  return [
    message(`u${index}`, 'user', `第 ${index} 轮：请继续检查模块 ${index} 的样式与测试。`),
    message(`th${index}`, 'thought', `先读模块 ${index} 的样式定义，再跑一次检查。思考标记-${index}`),
    { kind: 'tool', id: `tool:x${index}`, callId: `x${index}`, title: `npm run check -- module-${index}`, toolKind: 'execute', status: 'completed', content: [{ type: 'text', text: `module-${index} ok`, truncated: false }], locations: [], rawInput: null, turnId, subagent: null, permission: null },
    message(`a${index}`, 'agent', `### 模块 ${index}\n\n检查通过。改动集中在两处：\n\n- 间距改用令牌相加\n- 删除写死的像素值`),
    { kind: 'turn', id: `${turnId}-end`, turnId, reason: 'end_turn' },
  ];
}

const rounds = (count: number) => Array.from({ length: count }, (_, index) => round(index + 1)).flat();

/** Calls with no prompt before them (a replay): the lightweight ones group, a thought
 *  stands alone, the last read is its own card. Then two ordinary rounds. */
function detailConversation(id: string) {
  return snapshot({
    id,
    timeline: [
      toolItem('g1', { title: '读取 package.json', toolKind: 'read', status: 'completed', locations: [{ path: 'package.json', line: null }] }),
      toolItem('g2', { title: '搜索 AcpTimeline', toolKind: 'search', status: 'completed', content: [{ type: 'text', text: '3 matches', truncated: false }] }),
      { kind: 'message', id: 'th0', role: 'thought', text: '先确认配置文件位置。', truncated: false, turnId: 'turn-0', subagent: null },
      agentMessage('m0', '已经看完配置。', { turnId: 'turn-0' }),
      toolItem('solo', { title: '读取 README.md', toolKind: 'read', status: 'completed', content: [{ type: 'text', text: '# README', truncated: false }] }),
      ...rounds(2),
    ] as never,
  });
}

/** Asserts every fold the switch governs is in the given state. */
async function expectDetail(panel: Locator, open: boolean) {
  const group = panel.locator('[data-acp-tool-group] > button[aria-expanded]');
  await expect(group).toHaveAttribute('aria-expanded', String(open));
  const thought = panel.locator('details[data-item-id="th0"]');
  if (open) await expect(thought).toHaveAttribute('open', '');
  else await expect(thought).not.toHaveAttribute('open', '');
  const solo = panel.locator('[data-item-id="tool:solo"]');
  if (open) await expect(solo).toHaveAttribute('data-open', 'true');
  else await expect(solo).not.toHaveAttribute('data-open', /.*/);
  // A process is named after its first step.
  for (const process of ['process:th1', 'process:th2']) {
    const section = panel.locator(`[data-acp-process="${process}"]`);
    await expect(section.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', String(open));
  }
  if (open) {
    await expect(panel.locator('[data-item-id="th1"][data-step="thought"]')).toHaveAttribute('data-open', 'true');
    await expect(panel.locator('[data-item-id="tool:x1"][data-step="tool"]')).toHaveAttribute('data-open', 'true');
    await expect(panel.locator('[data-item-id="th1"]')).toContainText('思考标记-1');
  } else {
    await expect(panel.locator('[data-item-id="th1"]')).toHaveCount(0);
  }
}

test('the detailed process is off by default; Ctrl+O and the More menu open every fold and turn it back', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, { interaction: 'acp', conversations: [detailConversation('d1')] });
  await openWorkbench(page);
  const panel = panelOf(page, 'd1');
  await expect(panel.locator('[data-item-id="a2"]')).toBeVisible();

  // Default: the timeline as it always was.
  await expect(bodyOf(panel)).not.toHaveAttribute('data-acp-detail', /.*/);
  await expectDetail(panel, false);

  // Ctrl+O from the input and from the conversation itself.
  await panel.locator('[data-acp-composer] textarea').focus();
  await page.keyboard.press('Control+O');
  await expect(bodyOf(panel)).toHaveAttribute('data-acp-detail', '');
  await expectDetail(panel, true);
  // The input keeps the keyboard and nothing was typed or sent.
  await expect(panel.locator('[data-acp-composer] textarea')).toBeFocused();
  await expect(panel.locator('[data-acp-composer] textarea')).toHaveValue('');

  // A fold the reader closes while it is on stays closed until the next switch.
  await panel.locator('[data-acp-tool-group] > button[aria-expanded]').click();
  await expect(panel.locator('[data-acp-tool-group] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');

  await panel.getByRole('log').focus();
  await page.keyboard.press('Control+O');
  await expect(bodyOf(panel)).not.toHaveAttribute('data-acp-detail', /.*/);
  await expectDetail(panel, false);

  // The More menu: a checkable entry in 整理与视图 naming its key.
  await openPaneMenuItem(page, /^显示详细过程/);
  await expectDetail(panel, true);
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  await page.locator('[data-workbench-menu="root"]').getByRole('menuitem', { name: '整理与视图' }).click();
  const entry = page.locator('[data-acp-menu-detail]');
  await expect(entry).toHaveAttribute('aria-pressed', 'true');
  await expect(entry.locator('kbd')).toHaveText('Ctrl+O');
  await entry.click();
  await expectDetail(panel, false);

  // The shortcut panel lists it.
  await openPaneMenuItem(page, '键盘快捷键');
  await expect(page.locator('#workbench-shortcuts-panel')).toContainText('显示/隐藏详细过程');
  await expect(page.locator('#workbench-shortcuts-panel')).toContainText('CtrlO');
});

test('each conversation keeps its own switch, and find still opens a folded match', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, { interaction: 'acp', conversations: [detailConversation('d1'), detailConversation('d2')] });
  await openWorkbench(page);
  await tabOf(page, 'd1').click();
  const one = panelOf(page, 'd1');
  const two = panelOf(page, 'd2');
  await expect(one.locator('[data-item-id="a2"]')).toBeVisible();
  await one.getByRole('log').focus();
  await page.keyboard.press('Control+O');
  await expectDetail(one, true);

  await tabOf(page, 'd2').click();
  await expect(two.locator('[data-item-id="a2"]')).toBeVisible();
  await expect(bodyOf(two)).not.toHaveAttribute('data-acp-detail', /.*/);
  await expectDetail(two, false);

  // Find opens the folded process and thought holding the match (detail off).
  await page.keyboard.press('ControlOrMeta+Shift+F');
  const search = page.getByRole('search').getByRole('searchbox');
  await search.fill('思考标记-2');
  await expect(two.locator('[data-item-id="th2"][data-step="thought"]')).toHaveAttribute('data-open', 'true');
  await expect(two.locator('[data-item-id="th2"] mark').first()).toBeVisible();
  await search.press('Escape');

  await tabOf(page, 'd1').click();
  await expect(bodyOf(one)).toHaveAttribute('data-acp-detail', '');
  await expectDetail(one, true);
  await tabOf(page, 'd2').click();
  await expect(bodyOf(two)).not.toHaveAttribute('data-acp-detail', /.*/);
});

/** The first row reaching into the log and its distance from the log's top. */
const readingRow = (panel: Locator) => panel.evaluate((node) => {
  const log = node.querySelector<HTMLElement>('[role="log"]')!;
  const top = log.getBoundingClientRect().top;
  const row = [...node.querySelectorAll<HTMLElement>('[data-acp-row]')].find((element) => element.getBoundingClientRect().bottom > top + 1);
  return row ? { key: row.dataset.acpRow!, top: row.getBoundingClientRect().top - top } : null;
});
const rowTop = (panel: Locator, key: string) => panel.evaluate((node, key) => {
  const log = node.querySelector<HTMLElement>('[role="log"]')!;
  const row = [...node.querySelectorAll<HTMLElement>('[data-acp-row]')].find((element) => element.dataset.acpRow === key);
  return row ? row.getBoundingClientRect().top - log.getBoundingClientRect().top : null;
}, key);

test('switching the detailed process in a long conversation keeps the reading position; following stays at the latest', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'l1', timeline: rounds(120) as never })] });
  await openWorkbench(page);
  const panel = panelOf(page, 'l1');
  const log = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="a120"]')).toBeVisible();

  // Following the latest output: it keeps following.
  await log.focus();
  await page.keyboard.press('Control+O');
  await expect(bodyOf(panel)).toHaveAttribute('data-acp-detail', '');
  await expect.poll(() => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(2);
  await page.keyboard.press('Control+O');
  await expect(bodyOf(panel)).not.toHaveAttribute('data-acp-detail', /.*/);

  // Reading in the middle: the row in front of the reader stays where it was.
  await log.evaluate((node) => { node.scrollTop = (node.scrollHeight - node.clientHeight) * 0.5; node.dispatchEvent(new Event('scroll')); });
  // Rows render, are measured and settle (a quiet window, nothing else is expected).
  await page.waitForTimeout(400);
  // A reply that reaches just above the top edge is what the reader is in: it never folds.
  const reply = await log.evaluate((node) => {
    const top = node.getBoundingClientRect().top;
    const message = [...node.querySelectorAll<HTMLElement>('[data-acp-row] [data-role="agent"][data-item-id]')]
      .find((element) => element.getBoundingClientRect().top > top + 40);
    if (!message) return null;
    node.scrollTop += message.getBoundingClientRect().top - top + 4;
    node.dispatchEvent(new Event('scroll'));
    return message.dataset.itemId!;
  });
  expect(reply).not.toBeNull();
  await page.waitForTimeout(300);
  const before = await readingRow(panel);
  expect(before).not.toBeNull();
  expect(await panel.locator(`[data-acp-row="${before!.key}"] [data-item-id="${reply}"]`).count()).toBe(1);
  await log.focus();
  for (const on of [true, false]) {
    await page.keyboard.press('Control+O');
    if (on) await expect(bodyOf(panel)).toHaveAttribute('data-acp-detail', '');
    else await expect(bodyOf(panel)).not.toHaveAttribute('data-acp-detail', /.*/);
    await expect.poll(async () => Math.abs(((await rowTop(panel, before!.key)) ?? 1e6) - before!.top)).toBeLessThanOrEqual(2);
    // And it does not drift once rows settle.
    await page.waitForTimeout(300);
    expect(Math.abs(((await rowTop(panel, before!.key)) ?? 1e6) - before!.top)).toBeLessThanOrEqual(2);
  }
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
});

/** A long finished round: its process holds `steps` thoughts and commands. */
function longRound(index: number, steps: number): Item[] {
  const turnId = `turn-${index}`;
  const message = (id: string, role: string, text: string) => ({ kind: 'message', id, role, text, truncated: false, turnId, subagent: null });
  const work: Item[] = [];
  for (let step = 1; step <= steps; step += 1) {
    work.push(step % 2
      ? message(`th${index}-${step}`, 'thought', `第 ${step} 步：先看这里。\n再确认一次输入。\n最后写下结论。`)
      : { kind: 'tool', id: `tool:x${index}-${step}`, callId: `x${index}-${step}`, title: `npm run step -- ${step}`, toolKind: 'execute', status: 'completed', content: [{ type: 'text', text: `step ${step}\nok\ndone`, truncated: false }], locations: [], rawInput: null, turnId, subagent: null, permission: null });
  }
  return [message(`u${index}`, 'user', `第 ${index} 轮：长流程。`), ...work, message(`a${index}`, 'agent', `第 ${index} 轮完成。`), { kind: 'turn', id: `${turnId}-end`, turnId, reason: 'end_turn' }];
}

test('the first step in view inside a process that reaches above the viewport stays put when the steps above it open', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const timeline = [...rounds(20), ...longRound(21, 30), ...Array.from({ length: 20 }, (_, index) => round(22 + index)).flat()];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'p1', timeline: timeline as never })] });
  await openWorkbench(page);
  const panel = panelOf(page, 'p1');
  const log = panel.getByRole('log');
  const section = panel.locator('[data-acp-process="process:th21-1"]');
  await expect(panel.locator('[data-item-id="a41"]')).toBeVisible();

  // The reader opens the long process themselves and reads around step 24 at the top edge.
  // The log renders rows near the viewport only: walk down until the round is drawn.
  await expect.poll(() => log.evaluate((node) => {
    if (node.querySelector('[data-acp-process="process:th21-1"]')) return true;
    node.scrollTop = Math.max(0, node.scrollTop - node.clientHeight);
    node.dispatchEvent(new Event('scroll'));
    return false;
  }), { intervals: [50] }).toBe(true);
  await section.scrollIntoViewIfNeeded();
  await section.locator('[class*="processHead"] > button[aria-expanded]').click();
  const step = panel.locator('[data-item-id="tool:x21-24"]');
  await expect(step).toBeVisible();
  // Rows above the step are still being measured when the log first scrolls, so one scroll
  // can land elsewhere: re-aim until step 24 sits 60px below the top edge.
  await expect.poll(() => log.evaluate((node) => {
    const target = node.querySelector<HTMLElement>('[data-item-id="tool:x21-24"]');
    if (!target) return false;
    const offset = target.getBoundingClientRect().top - node.getBoundingClientRect().top - 60;
    if (Math.abs(offset) <= 2) return true;
    node.scrollTop += offset;
    node.dispatchEvent(new Event('scroll'));
    return false;
  }), { intervals: [50] }).toBe(true);
  // Rows render, are measured and settle (a quiet window, nothing else is expected).
  await page.waitForTimeout(400);
  // The first entry reaching into the viewport is a step deep in that process: the
  // steps above it open with the switch, which would push it down.
  const reading = await log.evaluate((node) => {
    const top = node.getBoundingClientRect().top;
    const row = [...node.querySelectorAll<HTMLElement>('[data-acp-row]')].find((element) => element.getBoundingClientRect().bottom > top + 1);
    const item = [...(row?.querySelectorAll<HTMLElement>('[data-item-id]') ?? [])]
      .find((element) => element.getBoundingClientRect().height > 1 && element.getBoundingClientRect().bottom > top + 1);
    return item ? { id: item.dataset.itemId!, top: item.getBoundingClientRect().top - top } : null;
  });
  expect(reading?.id).toMatch(/^(th21-|tool:x21-)2[0-4]$/);
  const topOf = () => log.evaluate((node, id) => {
    const item = [...node.querySelectorAll<HTMLElement>('[data-item-id]')].find((element) => element.dataset.itemId === id);
    return item ? item.getBoundingClientRect().top - node.getBoundingClientRect().top : 1e6;
  }, reading!.id);
  expect(await section.evaluate((node) => node.getBoundingClientRect().top - node.closest('[role="log"]')!.getBoundingClientRect().top)).toBeLessThan(0);

  await log.focus();
  await page.keyboard.press('Control+O');
  await expect(panel.locator('[data-item-id="th21-21"]')).toHaveAttribute('data-open', 'true');
  await expect.poll(async () => Math.abs((await topOf()) - reading!.top)).toBeLessThanOrEqual(2);
  // A quiet window: the position must not drift once rows settle.
  await page.waitForTimeout(300);
  expect(Math.abs((await topOf()) - reading!.top)).toBeLessThanOrEqual(2);

  // Back off: the process folds as it was before the reader opened it (the switch
  // resets choices); what is in front of the reader is that process's row.
  await page.keyboard.press('Control+O');
  await expect(bodyOf(panel)).not.toHaveAttribute('data-acp-detail', /.*/);
  await expect(section.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
});

test('Ctrl+O belongs to a focused terminal: the conversation beside it does not switch', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    sessions: [{ id: 't1', toolId: 'codex', projectId: null, directory: 'C:/term', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() }],
    conversations: [detailConversation('d1')],
  });
  await openWorkbench(page);
  await tabOf(page, 't1').click();
  const panel = panelOf(page, 'd1');
  await page.locator('[data-session-id="d1"]').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: /并排显示/ }).first().click();
  await expect(panel.locator('[data-item-id="a2"]')).toBeVisible();
  const terminal = page.locator('[data-pane-session="t1"] .xterm');
  await expect(terminal).toBeVisible();
  await expect(panel).toBeVisible();

  await terminal.click();
  await expect(page.locator('[data-pane-session="t1"] .xterm textarea')).toBeFocused();
  await page.keyboard.press('Control+O');
  // A quiet window: nothing is expected to change.
  await page.waitForTimeout(200);
  await expect(bodyOf(panel)).not.toHaveAttribute('data-acp-detail', /.*/);
  await expectDetail(panel, false);

  // Back in the conversation the key works again.
  await panel.getByRole('log').click({ position: { x: 4, y: 4 } });
  await page.keyboard.press('Control+O');
  await expect(bodyOf(panel)).toHaveAttribute('data-acp-detail', '');
});

const usage = (used: number, size = 200000) => ({ title: null, updatedAt: null, usage: { used, size, cost: null } });
const setUsage = (page: Page, id: string, used: number, seq: number) => page.evaluate(({ id, info, seq }) => (window as any).__acpSessionState(id, { info, seq }), { id, info: usage(used), seq });

test('the near-limit notice shows from 80%, offers a declared /compact and the summary, and stays closed until usage falls back', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'c1',
      commands: [{ name: 'compact', description: 'Compact the conversation', hint: null }, { name: 'review', description: 'Review', hint: null }],
      info: usage(120000),
      timeline: rounds(2) as never,
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page, 'c1');
  const notice = panel.locator('[data-acp-context-notice]');
  await expect(panel.locator('[data-item-id="a2"]')).toBeVisible();
  // 60%: the default view has no notice.
  await expect(notice).toHaveCount(0);

  const chip = notice.locator('[data-acp-context-chip]');
  const popover = notice.locator('[data-acp-context-popover]');
  // A mounted, empty live region waits below the threshold so the crossing is announced.
  const announce = panel.locator('[data-acp-context-announce]');
  await expect(announce).toHaveAttribute('role', 'status');
  await expect(announce).toHaveText('');
  let seq = 10;
  await setUsage(page, 'c1', 162000, seq++);
  await expect(notice).toBeVisible();
  await expect(chip).toHaveAttribute('aria-label', '上下文已用 81%，接近上限');
  await expect(announce).toHaveText('上下文已用 81%，接近上限');
  // No row of its own (ADR-3): the meter turns amber with the share, and the chip sits on
  // the input's action row beside it, inside the input card.
  const meter = panel.locator('[data-acp-actions] [data-acp-usage]');
  await expect(meter).toHaveAttribute('data-level', 'high');
  await expect(meter.locator('[data-acp-usage-percent]')).toHaveText('81%');
  await expect(panel.locator('[data-acp-actions] [data-acp-context-notice]')).toHaveCount(1);
  const noticeBox = (await notice.boundingBox())!;
  const composerBox = (await panel.locator('[data-acp-composer]').boundingBox())!;
  expect(noticeBox.height).toBeLessThanOrEqual(32);
  expect(noticeBox.y).toBeGreaterThanOrEqual(composerBox.y);
  expect(noticeBox.y + noticeBox.height).toBeLessThanOrEqual(composerBox.y + composerBox.height + 1);
  await expect(popover).toHaveCount(0);

  // The chip opens the popover; compact sends /compact as a prompt and closes it.
  await chip.click();
  await expect(chip).toHaveAttribute('aria-expanded', 'true');
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('上下文已用 81%，接近上限');
  const popoverBox = (await popover.boundingBox())!;
  expect(popoverBox.x).toBeGreaterThanOrEqual(0);
  expect(popoverBox.x + popoverBox.width).toBeLessThanOrEqual(1360 + 1);
  await notice.locator('[data-acp-context-compact]').click();
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['c1', '/compact']]);
  await expect(popover).toHaveCount(0);

  // Escape closes the popover without dismissing the notice.
  await chip.click();
  await expect(popover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await expect(chip).toBeVisible();

  // Tabbing through the popover keeps it open; tabbing past its last action closes it.
  await chip.click();
  await expect(popover).toBeVisible();
  await chip.focus();
  const dismiss = notice.locator('[data-acp-context-dismiss]');
  for (let step = 0; step < 6; step += 1) {
    if (await dismiss.evaluate((node) => node === document.activeElement)) break;
    await page.keyboard.press('Tab');
    await expect(popover).toBeVisible();
  }
  await expect(dismiss).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(popover).toHaveCount(0);
  await expect(chip).toBeVisible();

  // It is announced once: a later percentage change does not repeat it.
  await setUsage(page, 'c1', 166000, seq++);
  await expect(chip).toHaveAttribute('aria-label', /83%/);
  await expect(announce).toHaveText('上下文已用 81%，接近上限');

  // "Don't remind me": hovering around the threshold, or between 60% and 80%, keeps it closed.
  await chip.click();
  await notice.locator('[data-acp-context-dismiss]').click();
  await expect(notice).toHaveCount(0);
  for (const used of [170000, 150000, 164000]) {
    await setUsage(page, 'c1', used, seq++);
    await expect(panel.locator('[data-acp-telemetry]')).toHaveAttribute('aria-valuenow', String(used));
    await expect(notice).toHaveCount(0);
  }
  // Usage falls well back, then crosses again: it returns.
  await setUsage(page, 'c1', 60000, seq++);
  await expect(panel.locator('[data-acp-telemetry]')).toHaveAttribute('aria-valuenow', '60000');
  await expect(notice).toHaveCount(0);
  await setUsage(page, 'c1', 170000, seq++);
  await expect(notice).toBeVisible();
  await expect(chip).toHaveAttribute('aria-label', /85%/);
  // A new crossing is announced again.
  await expect(announce).toHaveText(/85%/);

  // The summary continuation opens the launcher with the summary.
  await chip.click();
  await notice.locator('[data-acp-context-summary]').click();
  await expect(page.locator('[data-workbench-launcher] [data-launcher-input]')).toHaveValue(/模块 2/);
});

test('without a declared compact command only the summary is offered; without usage there is no notice', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({ id: 'c-plain', commands: [{ name: 'review', description: 'Review', hint: null }], info: usage(190000), timeline: rounds(1) as never }),
      snapshot({ id: 'c-none', info: { title: null, updatedAt: null, usage: null }, timeline: rounds(1) as never }),
    ],
  });
  await openWorkbench(page);
  await tabOf(page, 'c-plain').click();
  const plain = panelOf(page, 'c-plain');
  const notice = plain.locator('[data-acp-context-notice]');
  await expect(notice).toBeVisible();
  await notice.locator('[data-acp-context-chip]').click();
  await expect(notice.locator('[data-acp-context-popover]')).toBeVisible();
  await expect(notice.locator('[data-acp-context-compact]')).toHaveCount(0);
  await expect(notice.locator('[data-acp-context-summary]')).toBeVisible();

  await tabOf(page, 'c-none').click();
  const none = panelOf(page, 'c-none');
  await expect(none.locator('[data-item-id="a1"]')).toBeVisible();
  await expect(none.locator('[data-acp-context-notice]')).toHaveCount(0);
  // A window of unknown size says nothing either.
  await page.evaluate(() => (window as any).__acpSessionState('c-none', { info: { title: null, updatedAt: null, usage: { used: 190000, size: 0, cost: null } }, seq: 20 }));
  await expect(none.locator('[data-acp-telemetry]')).toHaveAttribute('aria-valuenow', '190000');
  await expect(none.locator('[data-acp-context-notice]')).toHaveCount(0);

  // An ended conversation shows no notice.
  await page.evaluate(() => (window as any).__acpSessionState('c-plain', { state: 'closed', seq: 30 }));
  await tabOf(page, 'c-plain').click();
  await expect(plain.locator('[data-acp-context-notice]')).toHaveCount(0);
});

test('R5 / ADR-10: detailed process expands subagent cards and keeps large turns paginated on first screen', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const subagentTimeline: Item[] = [
    { kind: 'message', id: 'u1', role: 'user', text: '并行排查并执行大批量步骤', truncated: false, turnId: 'turn-1', subagent: null },
    {
      kind: 'subagent',
      id: 'subagent:sa-1',
      sessionId: 'sa-1',
      title: 'Inspect Worker',
      description: '检查子模块配置',
      state: 'completed',
      stopReason: 'end_turn',
      summary: '子代理检查完成',
      plan: [],
      config: [],
      usage: { used: 4200, size: 100000, cost: null },
      capabilities: [],
      turnId: 'turn-1',
    },
    {
      kind: 'tool',
      id: 'tool:sa-tool-1',
      callId: 'sa-tool-1',
      title: '读取 subagent.config.ts',
      toolKind: 'read',
      status: 'completed',
      content: [{ type: 'text', text: 'subagent output token', truncated: false }],
      locations: [],
      rawInput: null,
      turnId: 'turn-1',
      subagent: 'sa-1',
      permission: null,
    },
    { kind: 'message', id: 'sa-msg-1', role: 'agent', text: '子代理详细报告内容', truncated: false, turnId: 'turn-1', subagent: 'sa-1' },
    { kind: 'message', id: 'a1', role: 'agent', text: '子代理已汇报。', truncated: false, turnId: 'turn-1', subagent: null },
    { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' },
    ...longRound(2, 320),
  ];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'd-large', timeline: subagentTimeline as never })] });
  await openWorkbench(page);
  const panel = panelOf(page, 'd-large');
  await expect(panel.locator('[data-item-id="a2"]')).toBeVisible();

  const subagent = panel.locator('[data-acp-subagent="sa-1"]');
  const subagentBtn = subagent.locator('> button[aria-expanded]');
  const hugeProcess = panel.locator('[data-acp-process="process:th2-1"]');

  // Default: subagent card and huge process are collapsed.
  await expect(subagentBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(hugeProcess.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');

  // Enable detailed process: subagent card expands, huge turn stays paged to 40 steps with earlier-steps loader.
  await panel.getByRole('log').focus();
  await page.keyboard.press('Control+O');
  await expect(bodyOf(panel)).toHaveAttribute('data-acp-detail', '');
  await expect(subagentBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(subagent.locator('[data-acp-subagent-children]')).toContainText('子代理详细报告内容');

  await expect(hugeProcess.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'true');
  const stepRows = hugeProcess.locator('[data-step]');
  await expect(stepRows).toHaveCount(40);
  await expect(stepRows.last()).toHaveAttribute('data-open', 'true');
  const earlierBtn = hugeProcess.locator('[data-acp-process-earlier]');
  await expect(earlierBtn).toBeVisible();
  await earlierBtn.click();
  await expect(stepRows).toHaveCount(80);

  // Turning detailed process off collapses the subagent card and process back.
  await panel.getByRole('log').focus();
  await page.keyboard.press('Control+O');
  await expect(bodyOf(panel)).not.toHaveAttribute('data-acp-detail', /.*/);
  await expect(subagentBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(hugeProcess.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');
});

test('R7 / ADR-10: usage dropping below 0.6 and crossing 0.8 while hidden rearms a dismissed context notice', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'bg1',
        commands: [{ name: 'compact', description: 'Compact', hint: null }],
        info: usage(170000),
        timeline: rounds(1) as never,
      }),
      snapshot({ id: 'bg2', info: usage(20000), timeline: rounds(1) as never }),
    ],
  });
  await openWorkbench(page);
  await tabOf(page, 'bg1').click();
  const one = panelOf(page, 'bg1');
  const notice = one.locator('[data-acp-context-notice]');
  const chip = notice.locator('[data-acp-context-chip]');
  await expect(notice).toBeVisible();
  await expect(chip).toHaveAttribute('aria-label', /85%/);

  // Dismiss the notice, then switch to the other session so bg1 is hidden.
  await chip.click();
  await notice.locator('[data-acp-context-dismiss]').click();
  await expect(notice).toHaveCount(0);
  await tabOf(page, 'bg2').click();
  await expect(panelOf(page, 'bg2')).toBeVisible();

  // Staying above 60% while hidden does NOT rearm the notice.
  let seq = 20;
  await setUsage(page, 'bg1', 130000, seq++); // 65%
  await setUsage(page, 'bg1', 172000, seq++); // 86%
  await tabOf(page, 'bg1').click();
  await expect(one.locator('[data-acp-telemetry]')).toHaveAttribute('aria-valuenow', '172000');
  await expect(notice).toHaveCount(0);

  // Switch away again; now usage drops below 60% and climbs back past 80% while hidden.
  await tabOf(page, 'bg2').click();
  await expect(panelOf(page, 'bg2')).toBeVisible();
  await setUsage(page, 'bg1', 80000, seq++); // 40% (< 60%, rearms!)
  await setUsage(page, 'bg1', 176000, seq++); // 88% (>= 80%)

  // Returning visible shows the rearmed notice immediately.
  await tabOf(page, 'bg1').click();
  await expect(notice).toBeVisible();
  await expect(chip).toHaveAttribute('aria-label', /88%/);

  // Dismiss again at seq=24, hide bg1, and deliver stale out-of-order seq<=24 events
  // carrying <60% usage: stale events must NOT falsely rearm the dismissed notice.
  await chip.click();
  await notice.locator('[data-acp-context-dismiss]').click();
  await expect(notice).toHaveCount(0);
  await tabOf(page, 'bg2').click();
  await expect(panelOf(page, 'bg2')).toBeVisible();
  await page.evaluate(({ staleInfo }) => {
    const win = window as any;
    win.__acpEvent({ sessionId: 'bg1', seq: 10, kind: 'info', info: staleInfo });
    const current = win.__acpTest.conversations.find((item: any) => item.id === 'bg1');
    win.__acpEvent({ sessionId: 'bg1', seq: 11, kind: 'snapshot', snapshot: { ...current, seq: 11, info: staleInfo } });
  }, { staleInfo: usage(40000) });
  await setUsage(page, 'bg1', 178000, seq++); // 89% at newer seq

  await tabOf(page, 'bg1').click();
  await expect(one.locator('[data-acp-telemetry]')).toHaveAttribute('aria-valuenow', '178000');
  await expect(notice).toHaveCount(0);
});
