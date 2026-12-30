import type { Page } from '@playwright/test';
import { assertNoHorizontalOverflow, baseUrl, closeSheet, expect, installBridge, test } from './fixtures';

/*
 * A walk through the app with a desktop from before `features`: it knows neither the new methods nor the new fields.
 * Everything that worked with it still does, nothing new is offered or sent, and no page is empty or reports an error.
 */

const NEW_METHODS = ['acp_attachment_upload', 'acp_attachment_discard', 'web_push_set_preferences'];
const calls = (page: Page): Promise<Array<{ method: string; params?: any }>> =>
  page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog());

test('an older desktop: home, conversation, new session, terminal and settings work without errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await installBridge(page, { pendingMode: 'none', extraSessions: 3, legacyHost: true, hostBSessions: 2, hostBPermission: 'control' });
  // Every message that was shown, also one that has gone since.
  await page.addInitScript(() => {
    const seen = new Set<string>();
    (window as any).__ALERTS__ = seen;
    new MutationObserver(() => {
      for (const node of document.querySelectorAll('[role="alert"], [data-testid="mobile-toast"]')) {
        if (node.textContent?.trim()) seen.add(node.textContent.trim());
      }
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  const shown = async (screen: string) => {
    await assertNoHorizontalOverflow(page, screen);
    expect(await page.evaluate(() => [...(window as any).__ALERTS__]), screen).toEqual([]);
  };
  await page.goto(baseUrl);

  await expect(page.getByTestId('conversation-row-acp-extra-3')).toBeVisible();
  await page.getByTestId('home-filter').click();
  await expect(page.getByTestId('home-filter-all')).toBeVisible();
  await expect(page.getByTestId('home-filter-unread')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-all').click();
  await expect(page.getByTestId('conversation-row-host-macmini-acp-extra-1')).toBeVisible();
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(page.getByTestId('unread-dot')).toHaveCount(0);
  await shown('home');

  await page.getByTestId('conversation-row-acp-main').click();
  const composer = page.getByTestId('chat-composer-input');
  await expect(page.getByTestId('msg-agent-m-agent-1')).toBeVisible();
  await page.getByTestId('composer-add-btn').click();
  await expect(page.getByTestId('composer-attach-btn')).toBeVisible();
  await expect(page.getByTestId('composer-upload-btn')).toHaveCount(0);
  await page.getByTestId('composer-recent-btn').click();
  await page.keyboard.press('Escape');
  await composer.fill('Go on');
  await page.getByTestId('composer-send-btn').click();
  await expect(composer).toHaveValue('');
  await page.getByTestId('chat-menu-btn').click();
  await expect(page.getByTestId('menu-action-mute')).toBeVisible();
  await closeSheet(page, 'session-menu-sheet');
  await shown('conversation');
  await page.getByTestId('chat-back-btn').click();

  await page.getByTestId('terminal-row-pty-hidden').click();
  const input = page.getByTestId('terminal-input');
  await expect(input).toBeEnabled();
  await input.fill('git status');
  await page.getByTestId('terminal-send').click();
  await expect(input).toHaveValue('');
  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-mute').click();
  await closeSheet(page, 'terminal-more-sheet');
  await shown('terminal');
  await page.getByTestId('terminal-back').click();
  await expect(page.getByTestId('terminal-row-pty-hidden')).toContainText('已静音');

  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-open-notifications').click();
  await expect(page.getByTestId('settings-notif-completed')).toBeVisible();
  await page.getByTestId('settings-notif-completed').click();
  await expect(page.getByTestId('settings-webpush-section')).toContainText('不区分上面的类型');
  await page.getByTestId('settings-back-btn').click();
  await page.getByTestId('settings-open-quick-replies').click();
  await expect(page.getByTestId('quick-reply-edit-1')).toBeVisible();
  await page.getByTestId('settings-back-btn').click();
  await page.getByTestId('settings-back-btn').click();
  await shown('settings');

  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-prompt-input').fill('Start here');
  await expect(page.getByTestId('new-chat-submit-btn')).toBeEnabled();
  await expect(page.getByTestId('new-chat-file-input')).toHaveCount(0);
  await shown('new session');
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await expect(page.getByTestId('msg-agent-m-agent-1')).toBeVisible();
  await shown('started session');

  const log = await calls(page);
  expect(log.filter(({ method }) => NEW_METHODS.includes(method))).toEqual([]);
  expect(JSON.stringify(log)).not.toContain('"uploaded"');
  expect(errors).toEqual([]);
});
