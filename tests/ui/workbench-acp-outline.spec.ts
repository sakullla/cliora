import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

function multiTurnSnapshot(id = 'a1', title = '架构重构') {
  return snapshot({
    id,
    directory: 'C:/work',
    info: { title, updatedAt: null, usage: null },
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '修复登录验证与缓存', truncated: false, turnId: 't1', subagent: null },
      { kind: 'message', id: 'th1', role: 'thought', text: '先检查 auth.ts 实现', truncated: false, turnId: 't1', subagent: null },
      toolItem('call-1', {
        title: '读取 auth.ts',
        toolKind: 'read',
        status: 'completed',
        content: [{ type: 'text', text: 'export function verify() { return true; }' }],
        locations: [{ path: 'C:/work/src/auth.ts', line: 1 }],
        turnId: 't1',
      }),
      toolItem('call-2', {
        title: '编辑 auth.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'C:/work/src/auth.ts', oldText: 'old\n', newText: 'new\nline\n' }],
        locations: [{ path: 'C:/work/src/auth.ts', line: 1 }],
        turnId: 't1',
      }),
      agentMessage('a1-msg', '已修复登录验证逻辑。', { turnId: 't1' }),
      { kind: 'turn', id: 'end1', turnId: 't1', reason: 'end_turn' },
    ],
  });
}

test('per-pane right drawer offers ONLY 2 clean views (Changes & Steps/Subagents) and removes Outline, File Browser, and Git Delivery', async ({ page }) => {
  await installAcpMock(page, { conversations: [multiTurnSnapshot()] });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  // Process starts collapsed by default into 1 quiet summary line.
  const process = body.locator('[data-acp-process]').first();
  await expect(process).toBeVisible();
  await expect(process.locator('button[aria-expanded="false"]').first()).toBeVisible();

  // Click "详情" on the folded process line to open Steps view directly in the right drawer.
  await process.locator('[data-acp-process-inspect]').click();
  const inspector = body.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('[data-acp-steps-inspector="steps"]')).toBeVisible();
  await expect(inspector).toContainText('读取 auth.ts');

  // Exactly 2 view tabs: Changes and Steps/Subagents (no Outline, no File Browser, no Git Delivery).
  await expect(inspector.getByRole('tab')).toHaveCount(2);
  await expect(inspector.locator('[data-acp-outline]')).toHaveCount(0);
  await expect(inspector.locator('[data-acp-file-browser]')).toHaveCount(0);
  await expect(inspector.locator('[data-acp-inspector-git-delivery-toggle]')).toHaveCount(0);

  // Switch to Changes tab and inspect modified file.
  await inspector.getByRole('tab').first().click();
  await expect(inspector.locator('[data-acp-inspector-file="C:/work/src/auth.ts"]')).toBeVisible();
});

test('split panes operate independent right drawers and auto-switch to overlay on narrow pane widths', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await installAcpMock(page, {
    conversations: [
      multiTurnSnapshot('a1', '会话一'),
      multiTurnSnapshot('a2', '会话二'),
    ],
  });
  await openWorkbench(page);

  // Switch to 2-column split via top bar grid picker.
  await page.locator('[data-grid-picker-trigger]').click();
  await page.locator('[data-grid-topology-option="2h"]').click();

  const pane1 = page.locator('[data-acp-body="a1"]');
  const pane2 = page.locator('[data-acp-body="a2"]');
  await expect(pane1).toBeVisible();
  await expect(pane2).toBeVisible();

  // Open right drawer ONLY on pane 2 via its independent pane header button.
  await page.locator('[data-pane-session="a2"] [data-pane-head]').hover();
  await page.locator('[data-pane-inspector="a2"]').click();
  const inspector2 = pane2.locator('[data-acp-inspector]');
  await expect(inspector2).toBeVisible();
  // Pane 2 is < 780px wide in a 2-column 1360px split, so its drawer automatically uses overlay layout.
  await expect(inspector2).toHaveAttribute('data-layout', 'overlay');
  // Pane 1 stays completely unaffected and independent.
  await expect(pane1.locator('[data-acp-inspector]')).toHaveCount(0);

  // Opening pane 1's drawer works independently too.
  await page.locator('[data-pane-session="a1"] [data-pane-head]').hover();
  await page.locator('[data-pane-inspector="a1"]').click();
  await expect(pane1.locator('[data-acp-inspector]')).toBeVisible();
  await expect(pane2.locator('[data-acp-inspector]')).toBeVisible();
});

test('reply hover actions stay streamlined without bookmark star or side-chat clutter', async ({ page }) => {
  await installAcpMock(page, { conversations: [multiTurnSnapshot()] });
  await openWorkbench(page);

  const reply = page.locator('[data-acp-body="a1"] [data-item-id="a1-msg"]');
  await expect(reply).toBeVisible();
  await reply.hover();
  await expect(reply.locator('[data-acp-quote]')).toBeVisible();
  await expect(reply.locator('[data-acp-bookmark]')).toHaveCount(0);
  await expect(reply.locator('[data-acp-message-side-chat]')).toHaveCount(0);
});
