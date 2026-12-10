import { expect, test } from './sharedPage';
import { installAcpMock, openWorkbench, snapshot } from './acpMock';

/**
 * A conversation continued from Records opens in the workbench and takes the focus, even
 * when the workbench already holds an earlier conversation it would otherwise restore.
 * The inactive workbench heard none of the new conversation's events, and its terminal
 * list arrives before the conversation list: neither may drop the pending focus.
 */
test('continuing a record as a conversation focuses that new conversation, not the earlier one', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    acp: { state: 'supported', evidence: 'interactive', entry: { executable: 'codex-acp', args: [], origin: 'native', capabilities: { session: true, authorization: true, cancel: true, resume: true } } },
    conversations: [snapshot({ id: 'a1' })],
  });
  await page.addInitScript(() => {
    const session = { id: 'record-a', toolId: 'codex', nativeId: 'thread-1111', title: 'Review change', cwd: 'C:/project', model: 'gpt', projectId: null, startedAt: 1, updatedAt: 1, favorite: false, partial: false, stale: false, messageCount: 1, usageCount: 0 };
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = async (command: string, args: Record<string, unknown> = {}) => {
      if (command === 'refresh_history') return [];
      if (command === 'list_history_prices') return [];
      if (command === 'list_history_sessions') return [session];
      if (command === 'get_history_session') return { session, messages: [{ id: 'm1', role: 'user', text: 'Review change', timestamp: 1 }], usage: [], resumeReason: null };
      if (command === 'copy_history_resume_command') return 'codex resume thread-1111';
      if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
      return invoke(command, args);
    };
  });
  await openWorkbench(page);
  await expect(page.locator('[role="tab"][data-session-id="a1"]')).toHaveAttribute('aria-selected', 'true');

  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '记录', exact: true }).click();
  await page.getByRole('button', { name: '以 ACP 对话继续' }).click();

  const opened = page.locator('[role="tab"][data-session-id="a-2"]');
  await expect(opened).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[role="tab"][data-session-id="a1"]')).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('[data-acp="true"][data-pane-session="a-2"]')).toBeVisible();
});
