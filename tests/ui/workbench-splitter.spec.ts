import { expect, test } from './sharedPage';
import type { Locator } from '@playwright/test';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

function processSnapshot() {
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
      agentMessage('m1', '第一答', { turnId: 'turn-1' }),
      { kind: 'turn', id: 'end-1', reason: 'end_turn', turnId: 'turn-1' },
    ],
  });
}

const valueOf = async (locator: Locator) => Number(await locator.getAttribute('aria-valuenow'));

test('the session rail splitter reports its size range and moves with arrows, Home and End', async ({ page }) => {
  await installAcpMock(page, { conversations: [processSnapshot()] });
  await openWorkbench(page);

  const splitter = page.getByRole('separator', { name: '拖动调整会话栏宽度，双击还原' });
  await expect(splitter).toBeVisible();
  const min = Number(await splitter.getAttribute('aria-valuemin'));
  const max = Number(await splitter.getAttribute('aria-valuemax'));
  const start = await valueOf(splitter);
  expect(min).toBeLessThan(max);
  expect(start).toBeGreaterThanOrEqual(min);
  expect(start).toBeLessThanOrEqual(max);

  await splitter.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => valueOf(splitter)).toBe(start + 16);
  await page.keyboard.press('End');
  await expect.poll(() => valueOf(splitter)).toBe(max);
  await page.keyboard.press('Home');
  await expect.poll(() => valueOf(splitter)).toBe(min);
});

test('the changes drawer splitter reports its size range and current width', async ({ page }) => {
  await installAcpMock(page, { conversations: [processSnapshot()] });
  await openWorkbench(page);

  await page.locator('[data-tool="inspector"]').click();
  const splitter = page.locator('[data-acp-inspector-resizer]');
  await expect(splitter).toBeVisible();
  const min = Number(await splitter.getAttribute('aria-valuemin'));
  const max = Number(await splitter.getAttribute('aria-valuemax'));
  const now = await valueOf(splitter);
  expect(min).toBeLessThan(max);
  expect(now).toBeGreaterThanOrEqual(min);
  expect(now).toBeLessThanOrEqual(max);

  await splitter.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => valueOf(splitter)).toBeGreaterThan(now);
});

test('a turn process block is a labelled group, not one more landmark with the same name', async ({ page }) => {
  await installAcpMock(page, { conversations: [processSnapshot()] });
  await openWorkbench(page);

  const process = page.locator('[data-acp-body="a1"] [data-acp-process]').first();
  await expect(process).toBeVisible();
  await expect(process).toHaveAttribute('role', 'group');
  await expect(process).toHaveAccessibleName('工作过程');
});
