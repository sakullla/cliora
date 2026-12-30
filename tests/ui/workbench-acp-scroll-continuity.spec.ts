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

test('long replies navigate real headings by keyboard, retain the reading position and stay clear of the sticky outline', async ({ page }) => {
  const sections = Array.from({ length: 10 }, (_, i) => [
    `## ${i === 2 || i === 4 ? '实施方法' : '第 ' + (i + 1) + ' 章'}`, paragraph(i), paragraph(i + 1), paragraph(i + 2),
    '```sh\n# 这里不是一个标题\n```',
  ].join('\n\n'));
  const turn = [userMessage('u1', '给我写一份完整说明', 'turn-1'), agentMessage('manual', ['简介', ...sections].join('\n\n'))];
  await installAcpMock(page, { conversations: [
    snapshot({ id: 'a1', timeline: turn }),
    snapshot({ id: 'a2', timeline: [agentMessage('short', '## 开始\n\n准备好了\n\n## 继续\n\n下一步')] }),
  ] });
  await openWorkbench(page);
  const log = page.locator('[data-acp-body=a1] [role=log]');
  const outline = log.locator('[data-acp-reply-outline]');
  const select = outline.locator('[data-select-trigger]');
  const headings = log.locator('[data-tone=chat] [data-anchor]');
  const menu = page.locator('[data-select-panel]');
  const assertHeading = async (index: number) => {
    await expect(select).toHaveAttribute('data-value', String(index));
    await settled(log);
    const heading = headings.nth(index - 1);
    await expect(heading).toBeInViewport({ ratio: 1 });
    const nav = (await outline.boundingBox())!;
    const top = (await heading.boundingBox())!.y;
    expect(top).toBeGreaterThanOrEqual(nav.y + nav.height);
    expect(top).toBeLessThan(nav.y + nav.height + 18);
  };
  await expect(select).toBeVisible();
  await expect(headings).toHaveCount(10);
  await settled(log);
  await select.click();
  await expect(menu.getByRole('option')).toHaveCount(12);
  const search = menu.getByRole('textbox');
  await search.fill('实施方法');
  await expect(menu.getByRole('option')).toHaveCount(2);
  await search.press('ArrowDown');
  await search.press('Enter');
  await assertHeading(5);
  await expect(select).toBeFocused();
  await outline.locator('[data-acp-reply-previous]').click();
  await assertHeading(4);
  await outline.locator('[data-acp-reply-next]').click();
  await assertHeading(5);

  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', { seq: 3, timeline }),
    [...turn, userMessage('u2', '补充说明', 'turn-2'), agentMessage('answer', paragraph(3), { turnId: 'turn-2' })]);
  await expect(page.locator('[data-acp-jump-latest]')).toBeVisible();
  await assertHeading(5);
  await page.locator('[role=tab][data-session-id=a2]').click();
  await expect(page.locator('[data-acp-body=a2] [data-acp-reply-outline]')).toHaveCount(0);
  await page.locator('[role=tab][data-session-id=a1]').click();
  await expect(select).toBeVisible();
  await assertHeading(5);

  await page.setViewportSize({ width: 720, height: 480 });
  await select.press('Home');
  await expect(select).toHaveAttribute('data-value', '0');
  await expect(log.getByText('简介', { exact: true })).toBeInViewport();
  await select.click();
  await menu.locator('[role=option][data-value="4"]').click();
  await assertHeading(4);
  const jump = page.locator('[data-acp-jump-latest]');
  await expect(jump).toHaveAccessibleName(/回到最新/);
  const jumpBox = (await jump.boundingBox())!;
  expect(jumpBox.x).toBeGreaterThan(600);
  expect(jumpBox.width).toBeLessThan(80);
  await select.press('End');
  const fold = log.locator('[data-item-id=manual] [data-acp-agent-fold]');
  await expect(fold).toBeInViewport();
  await fold.click();
  await expect(outline).toHaveCount(0);
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
});

test('a long reply without headings can return directly to the first paragraph', async ({ page }) => {
  const body = Array.from({ length: 28 }, (_, i) => paragraph(i)).join('\n\n');
  const log = await openLong(page, [userMessage('u1', '正文', 'turn-1'), agentMessage('plain', body)]);
  await expect(log.locator('[data-acp-reply-outline]')).toBeHidden();
  const start = log.locator('[data-acp-reply-start]');
  await expect(start).toBeInViewport();
  await start.click();
  await expect(log).toBeFocused();
  await expect(log.getByText(paragraph(0), { exact: true })).toBeInViewport();
  await page.locator('[data-acp-jump-latest]').click();
  await expect.poll(() => distance(log)).toBeLessThanOrEqual(2);
});
