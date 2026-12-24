import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

const SAMPLE_OLD = 'export const version = 1;\n';
const SAMPLE_NEW = 'export const version = 2;\n';

function m1Snapshot() {
  return snapshot({
    id: 'a1',
    directory: 'C:/work',
    info: { title: '版本更新验证', updatedAt: null, usage: null },
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '更新版本号', truncated: false, turnId: 'turn-1', subagent: null },
      toolItem('call-edit', {
        title: '编辑 version.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'C:/work/src/version.ts', oldText: SAMPLE_OLD, newText: SAMPLE_NEW }],
        locations: [{ path: 'C:/work/src/version.ts', line: 1 }],
        turnId: 'turn-1',
      }),
      agentMessage('m1', '已更新 version.ts。', { turnId: 'turn-1' }),
      { kind: 'turn', id: 't1-end', turnId: 'turn-1', reason: 'end_turn' },
    ],
  });
}

test('R4 Workbench Cmd+K / Ctrl+K Command Palette & Inspector Follow Mode toggle', async ({ page }) => {
  await installAcpMock(page, { conversations: [m1Snapshot()] });
  await openWorkbench(page);
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  // Open unified single-track command palette via Ctrl+K
  await page.keyboard.press('Control+k');
  const palette = page.locator('[data-command-palette]');
  await expect(palette).toBeVisible();

  // Filter for Follow Mode action and trigger with Enter
  const input = palette.getByRole('combobox');
  await input.fill('Follow');
  await expect(palette.locator('[data-command-id="action:toggle-follow"]')).toBeVisible();
  await page.keyboard.press('Enter');

  // Inspector opens and Follow Mode is active (and legacy File Browser / Git Delivery are absent)
  await expect(palette).toBeHidden();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('[data-acp-follow-toggle]')).toHaveAttribute('aria-pressed', 'true');
  await expect(inspector.locator('[data-acp-file-browser]')).toHaveCount(0);
  await expect(inspector.locator('[data-acp-inspector-git-delivery-toggle]')).toHaveCount(0);

  // Switching to Steps tab manually pauses Follow Mode cleanly
  await inspector.getByRole('tab').nth(1).click();
  await expect(inspector.locator('[data-acp-steps-inspector]')).toBeVisible();
});
