import { expect, test } from './sharedPage';
import type { Page } from '@playwright/test';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

const LONG = '这一段回复很长。'.repeat(80);

function outlineSnapshot() {
  return snapshot({
    id: 'a1',
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '第一问：修复登录', truncated: false, turnId: 'turn-1', subagent: null },
      toolItem('call-edit', {
        title: '编辑 login.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'C:/work/src/login.ts', oldText: 'a\n', newText: 'a\nb\nc\n' }],
        locations: [{ path: 'C:/work/src/login.ts', line: 1 }],
        turnId: 'turn-1',
      }),
      agentMessage('m1', `第一答 ${LONG}`, { turnId: 'turn-1' }),
      { kind: 'turn', id: 'end-1', reason: 'end_turn', turnId: 'turn-1' },
      { kind: 'message', id: 'u2', role: 'user', text: '第二问：补测试', truncated: false, turnId: 'turn-2', subagent: null },
      agentMessage('m2', `第二答 ${LONG}`, { turnId: 'turn-2' }),
      { kind: 'turn', id: 'end-2', reason: 'failed', turnId: 'turn-2' },
      { kind: 'message', id: 'u3', role: 'user', text: '第三问：整理文档', truncated: false, turnId: 'turn-3', subagent: null },
      agentMessage('m3', `第三答 ${LONG}`, { turnId: 'turn-3' }),
    ],
  });
}

async function openOutline(page: Page) {
  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await inspector.getByRole('tab', { name: '大纲' }).click();
  const outline = inspector.locator('[data-acp-outline]');
  await expect(outline).toBeVisible();
  return outline;
}

/** The distance of an item's top from the log's top edge. */
async function offsetInLog(page: Page, itemId: string) {
  return page.evaluate((id) => {
    const log = document.querySelector('[data-acp-body="a1"] [role="log"]') as HTMLElement;
    const item = log.querySelector(`[data-item-id="${id}"]`) as HTMLElement | null;
    if (!item) return null;
    return item.getBoundingClientRect().top - log.getBoundingClientRect().top;
  }, itemId);
}

test('the outline lists every turn and a click brings its prompt to the top of the log', async ({ page }) => {
  await installAcpMock(page, { conversations: [outlineSnapshot()] });
  await openWorkbench(page);
  const outline = await openOutline(page);

  const rows = outline.locator('[data-acp-outline-turn]');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('1');
  await expect(rows.nth(0)).toContainText('第一问：修复登录');
  await expect(rows.nth(0)).toContainText('+2');
  await expect(rows.nth(0).locator('[data-acp-outline-files]')).toHaveText('1 个文件');
  await expect(rows.nth(1).locator('[data-acp-outline-files]')).toHaveCount(0);
  await expect(rows.nth(1)).toContainText('失败');
  // A plainly finished turn carries no state word.
  await expect(rows.nth(0)).not.toContainText('失败');

  await rows.nth(0).click();
  await expect.poll(() => offsetInLog(page, 'u1')).toBeLessThan(40);
  await expect.poll(() => offsetInLog(page, 'u1')).toBeGreaterThanOrEqual(0);
  await expect(rows.nth(0)).toHaveAttribute('aria-current', 'true');

  // Alt+↓ steps from the turn the outline went to, the same way.
  await page.locator('[data-acp-body="a1"] [role="log"]').focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect.poll(() => offsetInLog(page, 'u2')).toBeLessThan(40);
  await expect(rows.nth(1)).toHaveAttribute('aria-current', 'true');
});

test('bookmarks toggle on messages, filter the outline, persist locally and are walked with Alt+B', async ({ page }) => {
  await installAcpMock(page, { conversations: [outlineSnapshot()] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');

  const second = body.locator('[data-item-id="u2"]');
  await second.hover();
  const bookmark = second.locator('[data-acp-bookmark]');
  await bookmark.click();
  await expect(bookmark).toHaveAttribute('aria-pressed', 'true');
  // A bookmarked prompt keeps its pressed bookmark in sight without hovering.
  await page.mouse.move(0, 0);
  await expect(bookmark).toBeVisible();
  await expect.poll(() => bookmark.evaluate((node) => getComputedStyle(node).opacity)).toBe('1');

  const third = body.locator('[data-item-id="m3"]');
  await third.hover();
  await third.locator('[data-acp-bookmark]').click();

  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:acp-bookmarks') ?? '{}'))).toEqual({ a1: ['u2', 'm3'] });

  const outline = await openOutline(page);
  const filter = outline.locator('[data-acp-outline-bookmarks]');
  await expect(filter).toContainText('2');
  await filter.click();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(outline.locator('[data-acp-outline-turn]')).toHaveCount(2);
  await expect(outline.locator('[data-acp-outline-turn]').nth(0)).toContainText('第二问');
  await expect(outline.locator('[data-acp-outline-turn]').nth(1)).toContainText('第三问');

  // Alt+B walks the bookmarks in conversation order and wraps; Alt+Shift+B goes back.
  await body.locator('[role="log"]').focus();
  await page.keyboard.press('Alt+b');
  await expect(body.locator('[data-item-id="u2"][data-located]')).toHaveCount(1);
  await page.keyboard.press('Alt+b');
  await expect(body.locator('[data-item-id="m3"][data-located]')).toHaveCount(1);
  await page.keyboard.press('Alt+b');
  await expect(body.locator('[data-item-id="u2"][data-located]')).toHaveCount(1);
  await page.keyboard.press('Alt+Shift+B');
  await expect(body.locator('[data-item-id="m3"][data-located]')).toHaveCount(1);

  // Removing the last bookmark of a turn drops it from the filtered outline.
  await second.hover();
  await bookmark.click();
  await expect(outline.locator('[data-acp-outline-turn]')).toHaveCount(1);
});

test('a bookmarked reply whose tools float below its body keeps the pressed star in sight without covering the next row', async ({ page }) => {
  await installAcpMock(page, { conversations: [outlineSnapshot()] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  // The reply after the process has no head row: its actions float under the body.
  const reply = body.locator('[data-item-id="m1"]');
  await expect(reply).not.toHaveAttribute('data-head', /.*/);
  await reply.hover();
  const star = reply.locator('[data-acp-message-actions] [data-acp-bookmark]');
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'true');

  await page.mouse.move(0, 0);
  await expect.poll(() => star.evaluate((node) => getComputedStyle(node).opacity)).toBe('1');
  // The row stays inside the reply's own box, so the next item is never covered.
  const overhang = await reply.evaluate((node) => {
    const tools = node.querySelector('[data-acp-message-actions]') as HTMLElement;
    return tools.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom;
  });
  expect(overhang).toBeLessThanOrEqual(0.5);
});

test('at 720px the outline fits the overlay drawer and a click closes it onto the turn', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 800 });
  await installAcpMock(page, { conversations: [outlineSnapshot()] });
  await openWorkbench(page);
  const outline = await openOutline(page);
  const overflow = await outline.evaluate((node) => {
    const drawer = node.closest('[data-acp-inspector]') as HTMLElement;
    const clipped = [...drawer.querySelectorAll<HTMLElement>('[data-acp-outline-turn], [role="tab"]')]
      .filter((element) => element.getBoundingClientRect().right > drawer.getBoundingClientRect().right + 1);
    return { scroll: drawer.scrollWidth - drawer.clientWidth, clipped: clipped.length };
  });
  expect(overflow).toEqual({ scroll: 0, clipped: 0 });

  await outline.locator('[data-acp-outline-turn]').nth(1).click();
  await expect(page.locator('[data-acp-inspector]')).toBeHidden();
  await expect.poll(() => offsetInLog(page, 'u2')).toBeLessThan(40);
});
