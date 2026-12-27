import type { Locator, Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/* Reading-position continuity of a long conversation (R1), stable streamed code blocks (R2)
   and a "latest" button that sticks (R3). The conversations are longer than the full-render
   limit, so rows mount, unmount and are measured while the reader scrolls. */

const userMessage = (id: string, text: string, turnId: string) => (
  { kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId, subagent: null });

const paragraph = (seed: number) => `第 ${seed} 段说明：` + '滚动连续性验证使用的正文内容。'.repeat(3 + (seed * 7) % 11);

function replyText(index: number): string {
  const parts = [paragraph(index), paragraph(index + 3)];
  if (index % 3 === 0) parts.push('```ts\n' + Array.from({ length: 6 + index % 9 }, (_, line) => `const value${line} = ${line};`).join('\n') + '\n```');
  if (index % 4 === 0) parts.push(Array.from({ length: 5 }, (_, line) => `- 列表项 ${line + 1}`).join('\n'));
  parts.push(paragraph(index + 5));
  return parts.join('\n\n');
}

/** 76 turns of replies, code, lists and folded work processes. */
function longTimeline(turns = 76) {
  return Array.from({ length: turns }, (_, index) => {
    const turnId = `turn-${index}`;
    return [
      userMessage(`u-${index}`, `提问 ${index + 1}`, turnId),
      ...(index % 5 === 0 ? [toolItem(`call-${index}`, { title: `读取文件 ${index}`, toolKind: 'read', status: 'completed', turnId })] : []),
      agentMessage(`a-${index}`, replyText(index), { turnId }),
    ];
  }).flat();
}

async function openLong(page: Page, timeline: unknown[], state: 'ready' | 'running' = 'ready') {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', state, timeline: timeline as never })] });
  await openWorkbench(page);
  const log = page.locator('[data-acp-body="a1"]').getByRole('log');
  await expect(log).toBeVisible();
  // Replies show as plain text until the Markdown renderer has loaded.
  await expect(log.locator('[data-tone="chat"]').last()).toBeVisible();
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);
  await settled(log);
  return log;
}

const distance = (log: Locator) => log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);

/** Resolves once neither the position nor the height changed for six frames. */
const settled = (log: Locator) => log.evaluate((el) => new Promise<void>((resolve) => {
  let last = '';
  let still = 0;
  const step = () => {
    const now = `${el.scrollTop}:${el.scrollHeight}`;
    still = now === last ? still + 1 : 0;
    last = now;
    if (still >= 6) resolve();
    else requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}));

async function overLog(page: Page, log: Locator) {
  const box = (await log.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
}

/** The message nearest the middle of the view and where its top edge is. */
const middleItem = (log: Locator) => log.evaluate((el) => {
  const box = el.getBoundingClientRect();
  const middle = box.top + box.height / 2;
  let best = { id: '', top: 0, gap: Infinity };
  for (const node of el.querySelectorAll<HTMLElement>('[data-acp-row] > [data-item-id]')) {
    const top = node.getBoundingClientRect().top;
    if (Math.abs(top - middle) < best.gap) best = { id: node.dataset.itemId!, top, gap: Math.abs(top - middle) };
  }
  return best;
});

const itemTop = (log: Locator, id: string) => log.evaluate((el, target) => (
  el.querySelector<HTMLElement>(`[data-item-id="${target}"]`)?.getBoundingClientRect().top ?? null), id);

/** Replaces one message's text the way the host publishes it. */
const setText = (page: Page, id: string, text: string, extra: Record<string, unknown> = {}) => page.evaluate(({ id: target, text: next, extra: patch }) => {
  const host = window as any;
  const conversation = host.__acpTest.conversations.find((item: any) => item.id === 'a1');
  host.__seq = (host.__seq ?? 10) + 1;
  host.__acpSessionState('a1', {
    ...patch,
    timeline: conversation.timeline.map((item: any) => (item.id === target ? { ...item, text: next } : item)),
    seq: host.__seq,
  });
}, { id, text, extra });

/** One wheel step, measured in the page: how far the message in the middle moved and how tall each prompt is. */
async function wheelStep(page: Page, log: Locator, delta: number) {
  await log.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const middle = box.top + box.height / 2;
    const nodes = [...el.querySelectorAll<HTMLElement>('[data-acp-row] > [data-item-id]')];
    const best = nodes.map((node) => ({ id: node.dataset.itemId!, top: node.getBoundingClientRect().top }))
      .reduce((near, item) => (Math.abs(item.top - middle) < Math.abs(near.top - middle) ? item : near));
    (window as any).__middle = best;
  });
  await page.mouse.wheel(0, delta);
  return log.evaluate((el) => new Promise<{ id: string; moved: number | null; prompts: Array<[string, number]> }>((resolve) => {
    const from = (window as any).__middle as { id: string; top: number };
    const top = () => el.querySelector<HTMLElement>(`[data-item-id="${from.id}"]`)?.getBoundingClientRect().top ?? null;
    let last = '';
    let still = 0;
    const frame = () => {
      const at = top();
      const now = `${el.scrollTop}:${el.scrollHeight}`;
      // The wheel reaches the page asynchronously: count still frames only once the item has moved at all.
      still = at !== from.top && now === last ? still + 1 : 0;
      last = now;
      if (still < 6) { requestAnimationFrame(frame); return; }
      resolve({ id: from.id, moved: at === null ? null : at - from.top,
        prompts: [...el.querySelectorAll<HTMLElement>('[data-acp-row^="u-"]')].map((row) => [row.dataset.acpRow!, Math.round(row.getBoundingClientRect().height)]) });
    };
    requestAnimationFrame(frame);
  }));
}

test('R1: wheel steps up and back down move a long conversation by exactly the scrolled amount', async ({ page }) => {
  const log = await openLong(page, longTimeline());
  await overLog(page, log);
  const errors: number[] = [];
  const heights = new Map<string, Set<number>>();
  // Far enough up to draw prompts, code, lists and work processes that were never measured before.
  for (const delta of [...Array<number>(24).fill(-240), ...Array<number>(12).fill(240)]) {
    const { id, moved, prompts } = await wheelStep(page, log, delta);
    expect(moved, `${id} stays rendered`).not.toBeNull();
    errors.push(moved! + delta);
    for (const [key, height] of prompts) heights.set(key, (heights.get(key) ?? new Set()).add(height));
  }

  expect(Math.max(...errors.map(Math.abs)), `per-step errors: ${errors.map((value) => value.toFixed(1)).join(', ')}`).toBeLessThanOrEqual(1.5);
  expect(Math.abs(errors.reduce((sum, value) => sum + value, 0))).toBeLessThanOrEqual(6);
  // A prompt's height depends on its place in the conversation, not on being the first row drawn.
  expect(heights.size).toBeGreaterThan(10);
  expect([...heights].filter(([, seen]) => seen.size > 1).map(([key, seen]) => [key, [...seen]])).toEqual([]);
});

test('R1: a row growing above the view, or across its top edge, leaves what is being read in place', async ({ page }) => {
  const timeline = longTimeline();
  const long = Array.from({ length: 24 }, (_, index) => paragraph(index)).join('\n\n');
  const target = timeline.findIndex((item) => item.id === 'a-60');
  timeline[target] = agentMessage('a-60', long, { turnId: 'turn-60' });
  const log = await openLong(page, timeline);
  await overLog(page, log);

  /** Scrolls up by 60 and lets `id` grow in the same frame as the scroll event. */
  const growWhileScrollingUp = async (id: string, text: string, watch: string) => {
    await page.evaluate(({ id: row, text: next }) => {
      const el = document.querySelector('[data-acp-body="a1"] [role="log"]')!;
      (window as any).__grown = false;
      el.addEventListener('scroll', () => {
        const host = window as any;
        const conversation = host.__acpTest.conversations.find((item: any) => item.id === 'a1');
        host.__seq = (host.__seq ?? 10) + 1;
        host.__acpSessionState('a1', { timeline: conversation.timeline.map((item: any) => (item.id === row ? { ...item, text: next } : item)), seq: host.__seq });
        host.__grown = true;
      }, { once: true });
    }, { id, text });
    const read = () => page.evaluate((selector) => document.querySelector(selector)!.getBoundingClientRect().top, watch);
    const height = () => log.evaluate((el, row) => el.querySelector(`[data-acp-row="${row}"]`)!.getBoundingClientRect().height, id);
    const top = await read();
    const tall = await height();
    await page.mouse.wheel(0, -60);
    await expect.poll(() => page.evaluate(() => (window as any).__grown)).toBe(true);
    await expect.poll(height).toBeGreaterThan(tall + 100);
    await settled(log);
    return (await read()) - top;
  };

  /** Scrolls until the block's top is `at` px below the log's top edge. */
  const bring = async (selector: string, index: number, at: number, towards: number) => {
    for (let turn = 0; turn < 60; turn += 1) {
      const by = await log.evaluate((el, target) => {
        const node = el.querySelectorAll(target.selector)[target.index];
        const gap = node ? Math.round(node.getBoundingClientRect().top - el.getBoundingClientRect().top - target.at) : target.towards;
        if (Math.abs(gap) > 1) el.scrollTop += gap;
        return gap;
      }, { selector, index, at, towards });
      await settled(log);
      if (Math.abs(by) <= 1) return;
    }
    throw new Error(`${selector} did not settle at ${at}px`);
  };

  // Entirely above, also after the 60px: turn 59 starts 10px below the edge then.
  await bring('[data-acp-row="u-59"]', 0, -50, -400);
  const above = await growWhileScrollingUp('a-58', `${replyText(58)}\n\n${long}`, '[data-item-id="a-59"]');
  expect(Math.abs(above - 60), `moved ${above}`).toBeLessThanOrEqual(1.5);

  // Across the top edge: read the middle of the tall reply while its first paragraph grows.
  await bring('[data-item-id="a-60"] [data-tone="chat"] > p', 14, 40, 400);
  const across = await growWhileScrollingUp('a-60', '新增说明。'.repeat(200) + long, '[data-item-id="a-60"] [data-tone="chat"] > p:nth-of-type(15)');
  expect(Math.abs(across - 60), `moved ${across}`).toBeLessThanOrEqual(1.5);
});

/** Grows messages in the scroll event of one wheel step and returns how far `watch` moved. */
async function wheelWhileGrowing(page: Page, log: Locator, delta: number, growing: Record<string, string>, watch: string) {
  await page.evaluate((next) => {
    const host = window as any;
    host.__grown = false;
    document.querySelector('[data-acp-body="a1"] [role="log"]')!.addEventListener('scroll', () => {
      const conversation = host.__acpTest.conversations.find((item: any) => item.id === 'a1');
      host.__seq = (host.__seq ?? 10) + 1;
      host.__acpSessionState('a1', { timeline: conversation.timeline.map((item: any) => (next[item.id] ? { ...item, text: next[item.id] } : item)), seq: host.__seq });
      host.__grown = true;
    }, { once: true });
  }, growing);
  const top = () => log.evaluate((el, selector) => el.querySelector(selector)!.getBoundingClientRect().top, watch);
  const height = () => log.evaluate((el) => el.scrollHeight);
  const before = { top: await top(), height: await height() };
  await page.mouse.wheel(0, delta);
  await expect.poll(() => page.evaluate(() => (window as any).__grown)).toBe(true);
  await expect.poll(height).toBeGreaterThan(before.height + 60);
  await settled(log);
  return { moved: (await top()) - before.top, grew: (await height()) - before.height };
}

/** Wheels down until the end; only there does auto-follow come back. */
async function wheelToEnd(page: Page, log: Locator) {
  const latest = page.locator('[data-acp-jump-latest]');
  await expect(latest).toBeVisible();
  for (let turn = 0; turn < 20 && await distance(log) > 2; turn += 1) {
    await page.mouse.wheel(0, 1500);
    await settled(log);
  }
  await expect(latest).toBeHidden();
  await setText(page, 'a-75', `${replyText(75)}\n\n${paragraph(9).repeat(6)}`);
  await expect(log).toContainText(paragraph(9).repeat(2));
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);
}

const longText = Array.from({ length: 24 }, (_, index) => paragraph(index)).join('\n\n');

test('R1: scrolling down keeps the reading place while a row above, or the streamed reply too, grows by less or more than is left below', async ({ page }) => {
  const log = await openLong(page, longTimeline(), 'running');
  await overLog(page, log);
  for (const { name, growing, exceeds } of [
    { name: 'less than is left', growing: { 'a-70': `${replyText(70)}\n\n${paragraph(4)}\n\n${paragraph(6)}` }, exceeds: false },
    { name: 'more than is left', growing: { 'a-70': `${replyText(70)}\n\n${longText}` }, exceeds: true },
    { name: 'together with the reply', growing: { 'a-70': `${replyText(70)}\n\n${longText}`, 'a-75': `${replyText(75)}\n\n${longText}` }, exceeds: true },
  ]) {
    // Each round starts at the end of the original conversation, following its output.
    for (const id of ['a-70', 'a-75']) await setText(page, id, replyText(Number(id.slice(2))));
    await expect(log).not.toContainText(paragraph(9).repeat(2));
    await settled(log);
    expect(await distance(log), name).toBeLessThanOrEqual(2);
    await page.mouse.wheel(0, -900);
    await expect.poll(() => distance(log)).toBeGreaterThan(800);
    await settled(log);
    // Past the 400ms in which the upward wheel still counts as the reader's direction.
    await page.waitForTimeout(450);
    expect(await log.evaluate((el) => el.querySelector('[data-acp-row="a-70"]')!.getBoundingClientRect().bottom < el.getBoundingClientRect().top), name).toBe(true);
    const left = await distance(log);
    const watch = `[data-item-id="${(await middleItem(log)).id}"]`;
    const { moved, grew } = await wheelWhileGrowing(page, log, 60, growing, watch);
    expect(grew > left, name).toBe(exceeds);
    expect(Math.abs(moved + 60), `${name}: moved ${moved}`).toBeLessThanOrEqual(1.5);
    await wheelToEnd(page, log);
  }
});

test('R1: scrolling down keeps the reading place while the row across the top edge grows', async ({ page }) => {
  const timeline = longTimeline();
  timeline[timeline.findIndex((item) => item.id === 'a-74')] = agentMessage('a-74', longText, { turnId: 'turn-74' });
  const log = await openLong(page, timeline, 'running');
  await overLog(page, log);
  await page.mouse.wheel(0, -900);
  await expect.poll(() => distance(log)).toBeGreaterThan(800);
  await settled(log);
  await page.waitForTimeout(450); // past the upward wheel's 400ms, as above
  // A paragraph of the tall reply that is wholly in view.
  const index = await log.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const row = el.querySelector('[data-acp-row="a-74"]')!.getBoundingClientRect();
    if (row.top >= box.top || row.bottom <= box.top + 100) return -1;
    return [...el.querySelectorAll('[data-item-id="a-74"] [data-tone="chat"] > p')].findIndex((node) => node.getBoundingClientRect().top > box.top + 80);
  });
  expect(index).toBeGreaterThan(1);
  const left = await distance(log);
  const { moved, grew } = await wheelWhileGrowing(page, log, 60, { 'a-74': '新增说明。'.repeat(900) + longText },
    `[data-item-id="a-74"] [data-tone="chat"] > p:nth-of-type(${index + 1})`);
  expect(grew).toBeGreaterThan(left);
  expect(Math.abs(moved + 60), `moved ${moved}`).toBeLessThanOrEqual(1.5);
  await wheelToEnd(page, log);
});

test('R1: output that arrived meanwhile neither counts as reaching the end nor moves a held scrollbar', async ({ page }) => {
  const log = await openLong(page, longTimeline(), 'running');
  await overLog(page, log);
  await test.step('R1: output that arrived while the reader paused does not count as reaching the end', async () => {
    await page.mouse.wheel(0, -150);
    await expect.poll(() => distance(log)).toBeGreaterThan(100);
    await settled(log);
    await page.waitForTimeout(450); // past the upward wheel's 400ms, as above
    await setText(page, 'a-75', `${replyText(75)}\n\n${longText}`);
    await expect.poll(() => distance(log)).toBeGreaterThan(1000);
    await settled(log);
    const before = await log.evaluate((el) => el.scrollTop);
    await page.mouse.wheel(0, 140);
    await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBeGreaterThan(before);
    await settled(log);
    expect(Math.abs(await log.evaluate((el) => el.scrollTop) - before - 140)).toBeLessThanOrEqual(1.5);
    await wheelToEnd(page, log);
  });
  await test.step('R1: a held scrollbar moves on by what it is dragged after output arrived meanwhile', async () => {
    await setText(page, 'a-75', replyText(75));
    await expect(log).not.toContainText(paragraph(9).repeat(2));
    await settled(log);
    await page.mouse.wheel(0, -150);
    await expect.poll(() => distance(log)).toBeGreaterThan(100);
    await settled(log);
    await log.evaluate((el) => {
      const box = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: box.right - 4, clientY: box.top + 40 }));
    });
    await setText(page, 'a-75', `${replyText(75)}\n\n${longText}`);
    await expect.poll(() => distance(log)).toBeGreaterThan(1000);
    await settled(log);
    await page.waitForTimeout(450); // past the 400ms a gesture counts for
    const before = await log.evaluate((el) => el.scrollTop);
    await log.evaluate((el) => { el.scrollTop += 140; });
    await settled(log);
    expect(Math.abs(await log.evaluate((el) => el.scrollTop) - before - 140)).toBeLessThanOrEqual(1.5);
    await log.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })));
  });
});

const reportLines = (count: number) => ['status: completed', 'decision: approved', 'summary: 检查完成',
  ...Array.from({ length: count }, (_, index) => `item_${index}: value ${index}`)];

test('R2: a streamed code block keeps its node and inner scroll, and a closed report stays open', async ({ page }) => {
  const timeline = [...longTimeline(6), userMessage('u-s', '输出报告', 'turn-s'), agentMessage('a-s', '开始输出。', { turnId: 'turn-s' })];
  const log = await openLong(page, timeline, 'running');
  const lines = reportLines(60);
  const block = log.locator('[data-item-id="a-s"] [data-acp-code]');
  await setText(page, 'a-s', '开始输出：\n\n```yaml\n' + lines.slice(0, 40).join('\n'));
  await expect(block).toContainText('item_36');
  await block.evaluate((el) => {
    (window as any).__block = el;
    el.querySelector('pre')!.scrollTop = 120;
  });
  for (let count = 42; count <= lines.length; count += 3) {
    await setText(page, 'a-s', '开始输出：\n\n```yaml\n' + lines.slice(0, count).join('\n'));
    await expect(block).toContainText(`item_${count - 4}`);
  }
  const kept = () => block.evaluate((el) => ({ same: (window as any).__block === el, top: el.querySelector('pre')?.scrollTop ?? null }));
  expect(await kept()).toEqual({ same: true, top: 120 });
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);

  // The fence closes and text follows: the block neither folds nor is replaced.
  await setText(page, 'a-s', '开始输出：\n\n```yaml\n' + lines.join('\n') + '\n```\n\n报告结束。');
  await expect(log.getByText('报告结束。')).toBeVisible();
  await expect(block).toHaveAttribute('data-report', 'true');
  await expect(block).not.toHaveAttribute('data-folded', 'true');
  expect(await kept()).toEqual({ same: true, top: 120 });
  await setText(page, 'a-s', '开始输出：\n\n```yaml\n' + lines.join('\n') + '\n```\n\n报告结束。', { state: 'ready' });
  await expect(log.locator('[data-item-id="a-s"][data-streaming]')).toHaveCount(0);
  await expect(block).not.toHaveAttribute('data-folded', 'true');
  // The reader's own choice wins from there on.
  await block.locator('[data-code-fold]').click();
  await expect(block).toHaveAttribute('data-folded', 'true');
});

test('R2: a report in history starts folded, and an indented fence in a list stays open while it streams', async ({ page }) => {
  const report = '```yaml\n' + reportLines(30).join('\n') + '\n```';
  const timeline = [
    userMessage('u-h', '历史报告', 'turn-h'), agentMessage('a-h', `结果：\n\n${report}`, { turnId: 'turn-h' }),
    userMessage('u-s', '列表报告', 'turn-s'), agentMessage('a-s', '开始。', { turnId: 'turn-s' }),
  ];
  const log = await openLong(page, timeline, 'running');
  await expect(log.locator('[data-item-id="a-h"] [data-acp-code]')).toHaveAttribute('data-folded', 'true');

  const block = log.locator('[data-item-id="a-s"] [data-acp-code]');
  const lines = reportLines(30).map((line) => `    ${line}`);
  for (const count of [18, 24, 33]) {
    await setText(page, 'a-s', '1.  第一项\n\n    ```yaml\n' + lines.slice(0, count).join('\n'));
    await expect(block).toContainText(lines[count - 1].trim());
    await expect(block).toHaveAttribute('data-code-streaming', 'true');
    await expect(block).not.toHaveAttribute('data-folded', 'true');
  }
  await setText(page, 'a-s', '1.  第一项\n\n    ```yaml\n' + lines.join('\n') + '\n    ```\n\n2.  第二项');
  await expect(log.getByText('第二项')).toBeVisible();
  await expect(block).not.toHaveAttribute('data-code-streaming', 'true');
  await expect(block).not.toHaveAttribute('data-folded', 'true');
});

test('R2: content that shrinks up to the reader does not resume auto-follow', async ({ page }) => {
  const tail = Array.from({ length: 30 }, (_, index) => paragraph(index)).join('\n\n');
  const timeline = [...longTimeline(12), userMessage('u-s', '继续', 'turn-s'), agentMessage('a-s', tail, { turnId: 'turn-s' })];
  const log = await openLong(page, timeline, 'running');
  await overLog(page, log);
  await page.mouse.wheel(0, -500);
  const latest = page.locator('[data-acp-jump-latest]');
  await expect(latest).toBeVisible();
  await settled(log);
  // Past the 400ms in which a wheel still counts as the reader's own movement.
  await page.waitForTimeout(450);
  await setText(page, 'a-s', paragraph(1));
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(24);
  await settled(log);
  await expect(latest).toBeVisible();
  const top = await log.evaluate((el) => el.scrollTop);
  await setText(page, 'a-s', tail);
  await expect.poll(() => distance(log)).toBeGreaterThan(300);
  await settled(log);
  expect(Math.abs(await log.evaluate((el) => el.scrollTop) - top)).toBeLessThanOrEqual(1);
  await expect(latest).toBeVisible();
});

/** Replays wheel ticks 16ms apart; a tick the page does not prevent scrolls like the browser would. */
const wheelTicks = (log: Locator, deltas: number[], press = -1) => log.evaluate((el, { ticks, pressAt }) => new Promise<void>((resolve) => {
  let index = 0;
  const step = () => {
    if (index === pressAt) {
      const button = document.querySelector('[data-acp-jump-latest]')!;
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
    }
    if (index >= ticks.length) { resolve(); return; }
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: ticks[index] });
    if (el.dispatchEvent(event)) el.scrollTop += ticks[index];
    index += 1;
    setTimeout(step, 16);
  };
  step();
}), { ticks: deltas, pressAt: press });

test('R3: latest outlasts the inertia that was already running, and any new gesture leaves it at once', async ({ page }) => {
  const log = await openLong(page, [...longTimeline(20), agentMessage('a-s', '流式起始。', { turnId: 'turn-s' })], 'running');
  const latest = page.locator('[data-acp-jump-latest]');
  await overLog(page, log);
  await page.mouse.wheel(0, -900);
  await expect(latest).toBeVisible();
  await settled(log);

  // A strong fling decays through the press: 50 ticks (800ms), most of them well over 12px.
  const fling = Array.from({ length: 60 }, (_, index) => -Math.max(1, Math.round(90 * 0.95 ** index)));
  await wheelTicks(log, fling, 10);
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);
  await expect(latest).toBeHidden();
  await setText(page, 'a-s', '流式起始。\n\n' + paragraph(4).repeat(6));
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);

  // A gesture that starts afterwards leaves follow with its first small tick.
  await page.waitForTimeout(300); // the pause that ends the old wheel stream
  await wheelTicks(log, [-6, -14, -30]);
  await expect(latest).toBeVisible();

  // So does one that speeds up again right after the press.
  await wheelTicks(log, [-40, -30, -22, -16, -12, -60, -80], 3);
  await expect(latest).toBeVisible();

  // And the keyboard, with the inertia still being ignored.
  await wheelTicks(log, [-40, -36, -32, -28], 2);
  await expect(latest).toBeHidden();
  await log.focus();
  await page.keyboard.press('PageUp');
  await expect(latest).toBeVisible();
});

test('R3: latest is not pulled back to the active find match while output continues', async ({ page }) => {
  // The match sits in the first turn's work process, behind another step.
  const step = (callId: string, title: string) => toolItem(callId, { title, toolKind: 'read', status: 'completed', turnId: 'turn-0' });
  const timeline = [step('first', '读取配置'), step('match', '检查 FIND_MARKER'), ...longTimeline(20).slice(2),
    userMessage('u-s', '继续', 'turn-s'), agentMessage('a-s', '处理中。', { turnId: 'turn-s' })];
  const log = await openLong(page, timeline, 'running');
  await page.getByRole('region', { name: '当前会话' }).locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-find]').click();
  await page.locator('input[placeholder*="查找"]').first().fill('FIND_MARKER');
  await expect(log.locator('mark').first()).toBeInViewport();
  const latest = page.locator('[data-acp-jump-latest]');
  await expect(latest).toBeVisible();
  await settled(log);
  await latest.click();
  await expect(latest).toBeHidden();
  // The host trims the oldest step, which renames the process the match is in, and output
  // goes on; the old match must not take the view again.
  await page.evaluate(() => {
    const host = window as any;
    const conversation = host.__acpTest.conversations.find((item: any) => item.id === 'a1');
    host.__acpSessionState('a1', {
      timeline: conversation.timeline.slice(1).map((item: any) => (item.id === 'a-s' ? { ...item, text: '处理中，继续输出。' } : item)),
      seq: 40,
    });
  });
  await expect(log.getByText('处理中，继续输出。')).toBeInViewport();
  await settled(log);
  // Find refreshes on a delay; nothing may move the view within it.
  await page.waitForTimeout(500);
  await expect(latest).toBeHidden();
  expect(await distance(log)).toBeLessThanOrEqual(2);
});

test('R3: opening find again goes to the match although its process was renamed meanwhile', async ({ page }) => {
  const step = (callId: string, title: string) => toolItem(callId, { title, toolKind: 'read', status: 'completed', turnId: 'turn-0' });
  const timeline = [step('first', '读取配置'), step('match', '检查 FIND_MARKER'), ...longTimeline(20).slice(2)];
  const log = await openLong(page, timeline);
  const input = page.locator('input[placeholder*="查找"]').first();
  const openFind = async () => {
    await page.getByRole('region', { name: '当前会话' }).locator('[data-tool="more"]').click();
    await page.locator('[data-workbench-menu="root"] [data-stage-menu-find]').click();
    await input.fill('FIND_MARKER');
  };
  await openFind();
  await expect(log.locator('mark').first()).toBeInViewport();
  await settled(log);
  await page.locator('[data-acp-jump-latest]').click();
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);
  await input.press('Escape');
  await expect(input).toBeHidden();
  await page.evaluate(() => {
    const host = window as any;
    const conversation = host.__acpTest.conversations.find((item: any) => item.id === 'a1');
    host.__acpSessionState('a1', { timeline: conversation.timeline.slice(1), seq: 40 });
  });
  await settled(log);
  await openFind();
  await expect(log.locator('mark').first()).toBeInViewport();
});

const findInput = (page: Page) => page.locator('input[placeholder*="查找"]').first();

async function openFind(page: Page) {
  await page.getByRole('region', { name: '当前会话' }).locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-find]').click();
  await expect(findInput(page)).toBeVisible();
}

/** Two matches far apart near the start of a conversation that ends far below them. */
const markedTimeline = () => longTimeline(40).map((item) => (item.id === 'a-0' || item.id === 'a-9'
  ? { ...item, text: `FIND_MARKER OTHER_MARKER\n\n${(item as { text: string }).text}` }
  : item));

const currentMark = (log: Locator, id: string) => log.locator(`[data-item-id="${id}"] mark[data-find-current]`).first();

const showPage = (page: Page, name: string) => page.getByRole('navigation', { name: '页面' }).getByRole('button', { name, exact: true }).click();
const pickSession = (page: Page, id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`).click();

/** How the reader left the match: at the latest output or scrolled away, on the first match or one step on. */
type Round = { left: 'latest' | 'scrolled'; steps: number };
const FIRST: Round[] = [{ left: 'latest', steps: 0 }, { left: 'scrolled', steps: 1 }];
const STEPPED: Round[] = [{ left: 'scrolled', steps: 0 }, { left: 'latest', steps: 1 }];

/** Ways to leave the conversation with find open, and to come back to it. Every way sees both places and both
    step counts; the four pairs, and the requests after either place, are spread over the ways. */
const LEAVING: Array<{ name: string; state: 'ready' | 'ended'; rounds: Round[]; split?: boolean; leave: (page: Page) => Promise<void>; back: (page: Page) => Promise<void> }> = [
  { name: 'another conversation', state: 'ready', rounds: FIRST, leave: (page) => pickSession(page, 'a2'), back: (page) => pickSession(page, 'a1') },
  { name: 'another conversation, from an ended one', state: 'ended', rounds: STEPPED, leave: (page) => pickSession(page, 'a2'), back: (page) => pickSession(page, 'a1') },
  { name: 'the other pane of a split', state: 'ready', rounds: FIRST, split: true, leave: (page) => pickSession(page, 'a2'), back: (page) => pickSession(page, 'a1') },
  { name: 'another page', state: 'ready', rounds: STEPPED, leave: (page) => showPage(page, '资料库'), back: (page) => showPage(page, '工作台') },
];

for (const way of LEAVING) {
  test(`R3: with find open, coming back from ${way.name} keeps the place; a step, a search or opening find again goes to a match`, async ({ page }) => {
    await installAcpMock(page, { conversations: [
      snapshot({ id: 'a1', state: way.state, timeline: markedTimeline() as never }),
      snapshot({ id: 'a2', timeline: [agentMessage('b-0', '另一个会话 FIND_MARKER')] }),
    ] });
    await openWorkbench(page);
    await pickSession(page, 'a1');
    const log = page.locator('[data-acp-body="a1"]').getByRole('log');
    await expect(log.locator('[data-tone="chat"]').last()).toBeVisible();
    if (way.split) {
      await page.locator('[role="tab"][data-session-id="a2"]').click({ button: 'right' });
      await page.locator('[data-workbench-menu="root"] [data-session-menu-open-beside]').click();
      await expect(page.locator('[data-pane-session="a2"]')).toBeVisible();
      await pickSession(page, 'a1');
    }
    await settled(log);
    const latest = page.locator('[data-pane-session="a1"] [data-acp-jump-latest]');
    const input = findInput(page);

    for (const { left, steps } of way.rounds) {
      const label = `${left}, ${steps} steps`;
      await openFind(page);
      await input.fill('FIND_MARKER');
      await expect(currentMark(log, 'a-0'), label).toBeInViewport();
      for (let index = 0; index < steps; index += 1) await input.press('Enter');
      await expect(currentMark(log, steps ? 'a-9' : 'a-0'), label).toBeInViewport();
      await settled(log);
      if (left === 'latest') {
        await latest.click();
        await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);
      } else {
        await overLog(page, log);
        await page.mouse.wheel(0, 3000);
        await expect(log.locator('mark[data-find-current]').first()).not.toBeInViewport();
      }
      await settled(log);
      const before = await middleItem(log);
      await way.leave(page);
      if (!way.split) await expect(log).toBeHidden();
      else await expect(page.locator('[data-pane-session="a2"][data-focused]')).toBeVisible();
      await way.back(page);
      await expect(log).toBeVisible();
      await expect(input).toHaveValue('FIND_MARKER');
      // Find reveals on a delay; nothing may move the view within it.
      await page.waitForTimeout(400);
      await settled(log);
      if (left === 'latest') expect(await distance(log), label).toBeLessThanOrEqual(2);
      else expect(Math.abs((await itemTop(log, before.id) ?? Infinity) - before.top), label).toBeLessThanOrEqual(2);

      // Both return positions must survive every transition. Exercise the two ways
      // to request a new reveal once per transition instead of replaying both twice.
      if (left === 'scrolled') {
        await input.press('Enter');
        await expect(log.locator('mark[data-find-current]').first(), label).toBeInViewport();
        for (const query of ['OTHER_MARKER', 'FIND_MARKER']) {
          await settled(log);
          await latest.click();
          await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);
          await input.fill(query);
          await expect(currentMark(log, 'a-0'), `${label}, ${query}`).toBeInViewport();
        }
      } else {
        await input.press('Escape');
        await expect(input).toBeHidden();
        await openFind(page);
        await expect(input).toHaveValue('FIND_MARKER');
        await expect(currentMark(log, 'a-0'), `${label}, opened again`).toBeInViewport();
      }
      await settled(log);
      await input.press('Escape');
      await expect(input).toBeHidden();
    }
  });
}

test('R3: a step from the latest output lands on a match among rows not drawn before', async ({ page }) => {
  const log = await openLong(page, markedTimeline());
  await openFind(page);
  await findInput(page).fill('FIND_MARKER');
  await expect(currentMark(log, 'a-0')).toBeInViewport();
  await settled(log);
  await page.locator('[data-acp-jump-latest]').click();
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);
  await settled(log);
  await findInput(page).press('Enter');
  await expect(currentMark(log, 'a-9')).toBeInViewport();
  await settled(log);
  await expect(currentMark(log, 'a-9')).toBeInViewport();
});

test('R3: output that regroups the match does not bring back a reader who scrolled away from it', async ({ page }) => {
  const step = (callId: string, title: string) => toolItem(callId, { title, toolKind: 'read', status: 'completed', turnId: 'turn-0' });
  const log = await openLong(page, [step('first', '读取配置'), step('match', '检查 FIND_MARKER'), ...longTimeline(20).slice(2)]);
  await openFind(page);
  await findInput(page).fill('FIND_MARKER');
  await expect(log.locator('mark').first()).toBeInViewport();
  await settled(log);
  await overLog(page, log);
  await page.mouse.wheel(0, 2500);
  await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBeGreaterThan(2000);
  await settled(log);
  const before = await middleItem(log);
  await page.evaluate(() => {
    const host = window as any;
    const conversation = host.__acpTest.conversations.find((item: any) => item.id === 'a1');
    host.__acpSessionState('a1', { timeline: conversation.timeline.slice(1), seq: 40 });
  });
  // Find refreshes on a delay; nothing may move the view within it.
  await page.waitForTimeout(500);
  await settled(log);
  expect(Math.abs((await itemTop(log, before.id) ?? Infinity) - before.top)).toBeLessThanOrEqual(2);
  await findInput(page).press('Enter');
  await expect(log.locator('mark').first()).toBeInViewport();
});
