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

/** Grows messages in the scroll event of one wheel step and returns how far `watch` moved. */

/** Wheels down until the end; only there does auto-follow come back. */

const longText = Array.from({ length: 24 }, (_, index) => paragraph(index)).join('\n\n');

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

/** Replays wheel ticks 16ms apart; a tick the page does not prevent scrolls like the browser would. */

/** Two matches far apart near the start of a conversation that ends far below them. */

/** How the reader left the match: at the latest output or scrolled away, on the first match or one step on. */

/** Ways to leave the conversation with find open, and to come back to it. Every way sees both places and both
    step counts; the four pairs, and the requests after either place, are spread over the ways. */

