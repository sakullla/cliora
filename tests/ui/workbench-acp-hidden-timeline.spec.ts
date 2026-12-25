import type { Locator, Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/* A conversation hidden for a while gives its rows back. Coming back must show the same place,
   choices and draft, and mounting the rows in steps must never move what the reader sees. */

const timeline = (turns = 60) => Array.from({ length: turns }, (_, index) => {
  const turnId = `turn-${index}`;
  return [
    { kind: 'message' as const, id: `u-${index}`, role: 'user' as const, text: `提问 ${index}`, truncated: false, turnId, subagent: null },
    toolItem(`call-${index}`, { title: `npm run check-${index}`, toolKind: 'execute', status: 'completed', turnId, content: [{ type: 'text', text: Array.from({ length: 60 }, (_, line) => `输出 ${index}-${line}`).join('\n'), truncated: false }] }),
    agentMessage(`a-${index}`, `第 ${index} 轮说明。${'正文内容用来占据高度。'.repeat(6 + index % 7)}\n\n- 甲\n- 乙\n\n\`\`\`ts\nconst value = ${index};\nconst next = value + 1;\n\`\`\``, { turnId }),
  ];
}).flat();

const body = (page: Page, id: string) => page.locator(`[data-acp-body="${id}"]`);
const log = (page: Page, id: string) => body(page, id).locator('[role="log"]');
const composer = (page: Page, id: string) => body(page, id).locator('[data-acp-bottom-dock] textarea').first();
const tab = (page: Page, id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`);
const rows = (page: Page, id: string) => body(page, id).locator('[data-acp-row]');
/** The limit the application gives a hidden timeline, with room for the timer to run. */
const LONG_HIDDEN = 12_000;

async function start(page: Page, first: Record<string, unknown> = {}) {
  await page.clock.install();
  await installAcpMock(page, { conversations: [
    snapshot({ id: 'a1', timeline: timeline() as never, directory: '/work/one', ...first }),
    snapshot({ id: 'a2', timeline: timeline(2) as never, directory: '/work/two' }),
    snapshot({ id: 'a3', directory: '/work/three' }),
  ] });
  await openWorkbench(page);
  await tab(page, 'a1').click();
  await filled(page, 'a1');
}

const filled = async (page: Page, id: string) => {
  await expect(log(page, id)).toBeVisible();
  await expect(log(page, id)).not.toHaveAttribute('aria-busy', 'true');
  await expect(log(page, id).locator('[data-tone="chat"]').last()).toBeVisible();
};

async function leaveFor(page: Page, milliseconds: number) {
  await tab(page, 'a2').click();
  await expect(log(page, 'a2')).toBeVisible();
  await page.clock.runFor(milliseconds);
}

const place = (target: Locator, id: string) => target.evaluate((node, item) => (
  node.querySelector(`[data-item-id="${item}"]`)!.getBoundingClientRect().top - node.getBoundingClientRect().top), id);

/** Scrolls up as a reader does and puts one message near the top of the view. */
async function readAt(target: Locator, id: string) {
  await target.evaluate((node, item) => {
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true, cancelable: true }));
    node.scrollTop += node.querySelector(`[data-item-id="${item}"]`)!.getBoundingClientRect().top - node.getBoundingClientRect().top + 30;
  }, id);
}

test('a long hidden conversation frees its rows and returns to the same place, choices and draft', freshPage('page.clock'), async ({ page }) => {
  await start(page);
  const view = log(page, 'a1');
  await composer(page, 'a1').fill('还没有发送的草稿');
  await readAt(view, 'a-25');
  // A step and its whole output, opened above the place they read.
  const key = await view.evaluate((node) => (node.querySelector('[data-item-id="a-24"]')!.closest('[data-acp-row]')!.previousElementSibling as HTMLElement).dataset.acpRow!);
  const step = view.locator(`[data-acp-row="${key}"]`);
  while (await step.locator('[data-folded]').count() === 0) await step.locator('button[aria-expanded="false"]').first().click();
  await step.getByRole('button', { name: /全部/ }).first().click();
  await expect(step.getByText('输出 24-59')).toBeVisible();
  const opened = await view.locator('button[aria-expanded="true"]').count();
  await readAt(view, 'a-25');
  await expect(body(page, 'a1').locator('[data-acp-jump-latest]')).toBeVisible();
  const before = await place(view, 'a-25');

  await leaveFor(page, 3_000);
  expect(await rows(page, 'a1').count()).toBeGreaterThan(100);
  await page.clock.runFor(LONG_HIDDEN);
  await expect(rows(page, 'a1')).toHaveCount(0);
  await expect(rows(page, 'a2')).not.toHaveCount(0);

  await tab(page, 'a1').click();
  await expect(view).toBeVisible();
  expect(Math.abs(await place(view, 'a-25') - before)).toBeLessThanOrEqual(2);
  await filled(page, 'a1');
  expect(Math.abs(await place(view, 'a-25') - before)).toBeLessThanOrEqual(2);
  expect(await rows(page, 'a1').count()).toBeGreaterThan(100);
  expect(await view.locator('button[aria-expanded="true"]').count()).toBe(opened);
  await expect(step.locator('[data-folded]')).toHaveCount(0);
  await expect(body(page, 'a1').locator('[data-acp-jump-latest]')).toBeVisible();
  await expect(composer(page, 'a1')).toHaveValue('还没有发送的草稿');
});

test('a conversation at its end returns at its end with the output that came meanwhile', freshPage('page.clock'), async ({ page }) => {
  await start(page);
  await leaveFor(page, LONG_HIDDEN);
  await expect(rows(page, 'a1')).toHaveCount(0);
  await page.evaluate((item) => (window as any).__acpEvent({ sessionId: 'a1', seq: 9, kind: 'item', item }), agentMessage('late', '离开期间完成的回复', { turnId: 'turn-late' }));
  await page.clock.runFor(300);
  await tab(page, 'a1').click();
  await expect(log(page, 'a1').getByText('离开期间完成的回复')).toBeInViewport();
  await filled(page, 'a1');
  await expect(log(page, 'a1').getByText('离开期间完成的回复')).toBeInViewport();
  expect(await log(page, 'a1').evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(2);
});

test('rows mounted in steps never move the message being read', freshPage('page.clock'), async ({ page }) => {
  await start(page);
  await readAt(log(page, 'a1'), 'a-30');
  await leaveFor(page, LONG_HIDDEN);
  await expect(rows(page, 'a1')).toHaveCount(0);
  // Every frame from the first one on, while the remaining rows mount below and above.
  await page.evaluate(() => {
    const seen: Array<{ rows: number; top: number }> = [];
    (window as any).__seen = seen;
    const frame = () => {
      const node = document.querySelector('[data-acp-body="a1"] [role="log"]');
      const item = node?.querySelector('[data-item-id="a-30"]');
      if (node && item && node.clientHeight) seen.push({ rows: node.querySelectorAll('[data-acp-row]').length, top: item.getBoundingClientRect().top - node.getBoundingClientRect().top });
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await tab(page, 'a1').click();
  await filled(page, 'a1');
  const seen = await page.evaluate(() => (window as any).__seen as Array<{ rows: number; top: number }>);
  expect(new Set(seen.map((item) => item.rows)).size).toBeGreaterThan(3);
  const tops = seen.map((item) => item.top);
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(2);
});

test('going through conversations keeps only the last one left', freshPage('page.clock'), async ({ page }) => {
  await start(page);
  await leaveFor(page, 1_000);
  expect(await rows(page, 'a1').count()).toBeGreaterThan(100);
  await tab(page, 'a3').click();
  await page.clock.runFor(1_000);
  await expect(rows(page, 'a1')).toHaveCount(0);
  await expect(rows(page, 'a2')).not.toHaveCount(0);
});

test('a waiting approval keeps the rows of a hidden conversation', freshPage('page.clock'), async ({ page }) => {
  await start(page);
  await page.evaluate(() => (window as any).__acpAskPermission('a1', { callId: 'ask', title: 'npm publish', toolKind: 'execute', command: 'npm publish', requestId: 'request-1' }));
  await leaveFor(page, LONG_HIDDEN);
  expect(await rows(page, 'a1').count()).toBeGreaterThan(100);
});

test('a selection in a hidden conversation keeps its rows until it is gone', freshPage('page.clock'), async ({ page }) => {
  await start(page);
  await readAt(log(page, 'a1'), 'a-30');
  await leaveFor(page, 1_000);
  await log(page, 'a1').evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node.querySelector('[data-item-id="a-30"]')!);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  await page.clock.runFor(LONG_HIDDEN);
  expect(await rows(page, 'a1').count()).toBeGreaterThan(100);
  await page.evaluate(() => getSelection()!.removeAllRanges());
  await page.clock.runFor(LONG_HIDDEN);
  await expect(rows(page, 'a1')).toHaveCount(0);
});

test('find keeps the rows and its place while the conversation is hidden', freshPage('page.clock'), async ({ page }) => {
  await start(page);
  await log(page, 'a1').click();
  await page.keyboard.press('ControlOrMeta+Shift+F');
  const find = page.locator('[role="search"][data-find-mode]').getByRole('searchbox');
  await find.fill('第 12 轮说明');
  await page.clock.runFor(500);
  await expect(log(page, 'a1').getByText('第 12 轮说明').first()).toBeInViewport();
  await readAt(log(page, 'a1'), 'a-14');
  const before = await place(log(page, 'a1'), 'a-14');
  await leaveFor(page, LONG_HIDDEN);
  expect(await rows(page, 'a1').count()).toBeGreaterThan(100);
  await tab(page, 'a1').click();
  await page.clock.runFor(500);
  expect(Math.abs(await place(log(page, 'a1'), 'a-14') - before)).toBeLessThanOrEqual(2);
});
