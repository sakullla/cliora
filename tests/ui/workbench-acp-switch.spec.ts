import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';

/**
 * Coming back to a conversation paints it as it was (no blank frame, no rows jumping while
 * the rest of a short conversation joins), and coming back to the workbench page does not
 * replay the page entrance. Everything runs on the synthetic host in acpMock.ts.
 */

const table = '| 顺序 | 文件 | 内容 |\n| --- | --- | --- |\n| 1 | a.sql | 6 条 `ALTER`。四张出入库计划及单据明细表增加批次和单位快照，库存唯一键纳入批次 |\n| 2 | b.sql | 1 条 `ALTER`。新增规则范围 `scope_type` |';

function timeline(prefix: string) {
  const items = [];
  // Short enough (under 80 segments) to render whole, long enough to scroll.
  for (let index = 0; index < 30; index += 1) {
    items.push({ kind: 'message', id: `${prefix}u${index}`, role: 'user', text: `问题 ${index}`, truncated: false, turnId: `t${index}`, subagent: null });
    items.push(agentMessage(`${prefix}m${index}`, `第 ${index} 段说明。\n\n${table}\n\n生产库尚未核验。`, { turnId: `t${index}` }));
  }
  return items;
}

/** Records, frame by frame, what the visible conversation shows while `action` runs and settles. */
async function framesDuring(page: Page, targetSession: string, action: () => Promise<void>) {
  await page.evaluate((target) => {
    const store = window as unknown as { __frames: string[]; __framesDone: boolean };
    store.__frames = [];
    store.__framesDone = false;
    const start = performance.now();
    let targetSince: number | null = null;
    let targetCount = 0;
    const tick = () => {
      const pane = [...document.querySelectorAll<HTMLElement>('[data-acp="true"][data-pane-session]')].find((node) => !node.hidden);
      if (pane) {
        const rows = pane.querySelectorAll('[data-acp-row]').length;
        const tables = [...pane.querySelectorAll('table')].map((node) => node.getBoundingClientRect()).filter((rect) => rect.bottom > 0 && rect.top < innerHeight).map((rect) => Math.round(rect.top));
        store.__frames.push(`${pane.dataset.paneSession}|${rows}|${tables.join(',')}`);
        if (pane.dataset.paneSession === target) {
          if (targetSince === null) targetSince = performance.now();
          targetCount += 1;
        }
      }
      const now = performance.now();
      const settled = targetSince !== null && targetCount >= 6 && now - targetSince >= 400;
      if (!settled && now - start < 3000) requestAnimationFrame(tick);
      else store.__framesDone = true;
    };
    requestAnimationFrame(tick);
  }, targetSession);
  await action();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __framesDone: boolean }).__framesDone)).toBe(true);
  return page.evaluate(() => (window as unknown as { __frames: string[] }).__frames);
}

test('switching back to a conversation shows its rows at once and nothing moves while it settles', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', timeline: timeline('a') as never }), snapshot({ id: 'a2', timeline: timeline('b') as never })] });
  await openWorkbench(page);
  const tab = (id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`);
  await expect(page.locator('[data-acp="true"][data-pane-session="a1"] table').first()).toBeVisible();
  await tab('a2').click();
  await expect(page.locator('[data-acp="true"][data-pane-session="a2"] table').first()).toBeVisible();
  // Long enough for the hidden pane to let its rows go, as it does in use.
  await page.waitForTimeout(200);

  const frames = (await framesDuring(page, 'a1', () => tab('a1').click())).filter((frame) => frame.startsWith('a1|'));
  expect(frames.length).toBeGreaterThan(3);
  // Never a blank conversation, and the tables in view stay where they first appeared.
  expect(frames.filter((frame) => frame.split('|')[1] === '0')).toEqual([]);
  expect(new Set(frames.map((frame) => frame.split('|')[2])).size).toBe(1);
});

test('the workbench page comes back without replaying the page entrance', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', timeline: timeline('a') as never })] });
  await openWorkbench(page);
  await expect(page.locator('[data-acp="true"][data-pane-session="a1"] table').first()).toBeVisible();
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  const shell = page.locator('.content-inner > div').filter({ has: page.locator('[data-acp="true"]') });
  await expect(shell).toBeVisible();
  expect(await shell.evaluate((node) => getComputedStyle(node).animationName)).toBe('none');
});
