import { expect, test } from '@playwright/test';
import { installAcpMock, openWorkbench, snapshot } from './acpMock';

test('default idle and running views add no permanent force-stop controls (R11, R16)', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        state: 'ready',
        timeline: [{ kind: 'message', id: 'u1', role: 'user', text: 'hello', truncated: false, turnId: 'turn-1', subagent: null }],
      }),
    ],
  });
  await openWorkbench(page);
  const primary = page.locator('[data-acp-primary]');
  await expect(primary.locator('button')).toHaveCount(1);
  await expect(primary.locator('button[data-variant="primary"]')).toBeVisible();
  await expect(primary.locator('button[data-variant="force-stop"]')).toHaveCount(0);

  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 2 }));
  await expect(primary.locator('button')).toHaveCount(1);
  await expect(primary.locator('button[data-variant="stop"]')).toBeEnabled();
  await expect(primary.locator('button[data-variant="stop"]')).toContainText('停止');
  await expect(primary.locator('button[data-variant="force-stop"]')).toHaveCount(0);
});

test('stopping stays disabled during grace period, upgrades in place to Force stop after 6s, and recovers on click (R16)', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-10T10:00:00.000Z') });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        state: 'running',
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: 'long task', truncated: false, turnId: 'turn-1', subagent: null },
          { kind: 'message', id: 'm1', role: 'agent', text: 'working…', truncated: false, turnId: 'turn-1', subagent: null },
        ],
      }),
    ],
  });
  await openWorkbench(page);
  const primary = page.locator('[data-acp-primary]');
  const stopBtn = primary.locator('button[data-variant="stop"]');
  await expect(stopBtn).toBeEnabled();
  await stopBtn.click();

  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.cancels.length)).toBe(1);

  // Host transitions into stopping with stoppingSince = now.
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', { state: 'stopping', stoppingSince: Date.now(), seq: 2 });
  });

  // Within the 6s grace period, the same slot stays disabled with "正在停止…".
  await expect(primary.locator('button')).toHaveCount(1);
  await expect(primary.locator('button[data-variant="stop"]')).toBeDisabled();
  await expect(primary.locator('button[data-variant="stop"]')).toContainText('正在停止…');
  await expect(primary.locator('button[data-variant="force-stop"]')).toHaveCount(0);

  await page.clock.fastForward(4000);
  await expect(primary.locator('button[data-variant="stop"]')).toBeDisabled();
  await expect(primary.locator('button[data-variant="force-stop"]')).toHaveCount(0);

  // Past the 6s grace period, the same button slot upgrades in place to enabled "强制停止".
  await page.clock.fastForward(2500);
  await expect(primary.locator('button')).toHaveCount(1);
  const forceBtn = primary.locator('button[data-variant="force-stop"]');
  await expect(forceBtn).toBeEnabled();
  await expect(forceBtn).toContainText('强制停止');

  // Clicking Force stop invokes acp_force_stop, exits stopping, and shows the timeline notice.
  await forceBtn.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.forceStops)).toEqual(['a1']);
  await expect(primary.locator('button[data-variant="primary"]')).toBeVisible();
  await expect(primary.locator('button[data-variant="force-stop"]')).toHaveCount(0);
  await expect(page.getByText('agent 未在预期时间内响应停止，已强制结束本轮。')).toBeVisible();
});

test('clicking Send now on a queued item while stopping moves it to the top and resends cancel (R16)', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        state: 'stopping',
        stoppingSince: Date.now(),
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: 'first', truncated: false, turnId: 'turn-1', subagent: null },
        ],
        queue: {
          items: [
            { id: 'q1', text: '排队项一', attachments: [], labels: [] },
            { id: 'q2', text: '排队项二', attachments: [], labels: [] },
          ] as any,
          paused: false,
          error: '',
        },
      }),
    ],
  });
  await openWorkbench(page);
  const items = page.locator('[data-acp-queue-item]');
  await expect(items).toHaveCount(2);

  // Click "停止后发送" on the second queued item while already stopping.
  await items.nth(1).locator('[data-acp-queue-now]').click();

  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.cancels)).toEqual(['a1']);
  await expect(items.first()).toHaveAttribute('data-entry-id', 'q2');
  await expect(items.first()).toHaveAttribute('data-immediate', 'true');
});

test('English locale shows Stopping… during grace period and Force stop after grace period (R10, R16)', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-10T10:00:00.000Z') });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        state: 'stopping',
        stoppingSince: new Date('2026-12-10T10:00:00.000Z').getTime(),
        timeline: [{ kind: 'message', id: 'u1', role: 'user', text: 'hello', truncated: false, turnId: 'turn-1', subagent: null }],
      }),
    ],
  });
  await page.addInitScript(() => { localStorage.setItem('cliora:language', 'en'); });
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Pages' }).getByRole('button', { name: 'Workbench', exact: true }).click();
  const primary = page.locator('[data-acp-primary]');
  await expect(primary.locator('button[data-variant="stop"]')).toBeDisabled();
  await expect(primary.locator('button[data-variant="stop"]')).toContainText('Stopping…');

  await page.clock.fastForward(6500);
  const forceBtn = primary.locator('button[data-variant="force-stop"]');
  await expect(forceBtn).toBeEnabled();
  await expect(forceBtn).toContainText('Force stop');
});
