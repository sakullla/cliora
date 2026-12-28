import { baseUrl, closeSheet, expect, installBridge, test } from './fixtures';

test('Thumb-friendly Composer: clearly labeled Send/Stop/Steer, slash & mention overlays, and Model/Mode sheet', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none', sessionState: 'ready' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  const input = page.getByTestId('chat-composer-input');
  await expect(page.getByTestId('composer-send-btn')).toContainText('发送');

  // Slash overlay
  await input.fill('/com');
  await expect(page.getByTestId('slash-menu')).toBeVisible();
  await page.getByTestId('slash-cmd-compact').click();
  await expect(input).toHaveValue('/compact ');

  // @ file mention overlay
  await input.fill('Check @auth');
  await expect(page.getByTestId('mention-menu')).toBeVisible();
  await page.getByTestId('mention-file-src/authz.rs').click();
  await expect(input).toHaveValue(/src\/authz\.rs/);

  // Model/Mode sheet
  await page.getByTestId('composer-config-chip').click();
  await expect(page.getByTestId('composer-config-sheet')).toBeVisible();
  await page.getByTestId('config-opt-mode-plan').click();
  await expect(page.getByTestId('composer-config-sheet')).toBeHidden();

  // Send prompt
  await input.fill('Ship the clean mobile PWA');
  await page.getByTestId('composer-send-btn').click();
  await expect(input).toHaveValue('');

  // Running state shows clearly labeled Stop + Steer/Queue
  await installBridge(page, { pendingMode: 'none', sessionState: 'running' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('composer-stop-btn')).toContainText('停止');
  await page.getByTestId('chat-composer-input').fill('Also check dark theme');
  await expect(page.getByTestId('composer-queue-btn')).toBeVisible();
  await expect(page.getByTestId('composer-steer-toggle')).toBeVisible();
});

test('R1: lost send receipt persists across reload, reconciles without silent resend, and unlocks draft', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'none',
    sessionState: 'ready',
    sendPromptTimeout: 'timeout_absent',
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  const input = page.getByTestId('chat-composer-input');
  await input.fill('Verify lost receipt flow');
  await page.getByTestId('composer-send-btn').click();

  // Unverified send bar appears and locks composer without silent resend
  await expect(page.getByTestId('send-pending-bar')).toBeVisible();
  await expect(page.getByTestId('composer-send-btn')).toBeDisabled();

  // Persists across full page reload
  await page.reload();
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('send-pending-bar')).toBeVisible();

  // Check delivery status -> reports absent (not auto-resent)
  await page.getByTestId('send-pending-check-btn').click();
  await expect(page.getByTestId('send-pending-status')).toContainText('未发现');

  // Verify no duplicate acp_send_prompt occurred on reload/check
  const sendCallsBefore = await page.evaluate(
    () => (window as any).__MOBILE_TEST__.getRpcLog().filter((c: any) => c.method === 'acp_send_prompt').length,
  );
  expect(sendCallsBefore).toBe(0);

  // Explicitly unlock draft -> composer editable with original text preserved
  await page.getByTestId('send-pending-unlock-btn').click();
  await expect(page.getByTestId('send-pending-bar')).toHaveCount(0);
  await expect(input).toHaveValue('Verify lost receipt flow');
  await expect(page.getByTestId('composer-send-btn')).toBeEnabled();
});

test('R2: media lazy load & lightbox, structured tool content, subagent history, 420-item virtualization, search, quote, and capsule memory', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'none',
    sessionState: 'ready',
    includeRichMediaAndSubagent: true,
    longTimelineCount: 420,
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-timeline')).toBeVisible();

  // Virtualized DOM count stays bounded well below 420 messages
  const renderedRows = await page.locator('[data-testid="chat-timeline"] [data-index]').count();
  expect(renderedRows).toBeGreaterThan(0);
  expect(renderedRows).toBeLessThan(80);

  // Search finds early turn marker ALPHA_MARKER_42 and scrolls to it
  await page.getByTestId('chat-search-btn').click();
  await page.getByTestId('chat-search-input').fill('ALPHA_MARKER_42');
  await expect(page.getByTestId('chat-search-count')).toContainText('1 / 1');
  await expect(page.getByText('Needle keyword ALPHA_MARKER_42')).toBeVisible();

  // Quote to draft appends without overwriting existing user text
  const composer = page.getByTestId('chat-composer-input');
  await composer.fill('Existing note');
  await page.getByTestId('msg-quote-m-long-12').click();
  await expect(composer).toHaveValue(/Existing note[\s\S]*ALPHA_MARKER_42/);
  await page.getByTestId('chat-search-close').click();

  // Search for rich media & subagent items in early turn
  await page.getByTestId('chat-search-btn').click();
  await page.getByTestId('chat-search-input').fill('diagnostic screenshot');
  await expect(page.getByTestId('chat-search-count')).toContainText('1 / 1');
  const mediaImg = page.locator('[data-testid="chat-timeline"] img').first();
  await expect(mediaImg).toBeVisible();
  await mediaImg.click();
  await expect(page.getByTestId('media-lightbox')).toBeVisible();
  await page.getByTestId('media-lightbox-close').click();
  await page.getByTestId('chat-search-close').click();

  // Scroll to top of timeline so turn-1 process capsule is mounted stably in virtualizer
  await page.getByTestId('chat-scroll-container').evaluate((el) => {
    el.scrollTop = 0;
  });
  // Expand process capsule -> inspect structured tool diff & terminal, then subagent lazy history
  const toggle = page.getByTestId('process-toggle-process:m-thought-1');
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  // Round-trip to ChangesScreen preserves capsule expanded state
  await page.getByTestId('chat-changes-btn').click();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();
  await page.getByTestId('changes-back-btn').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  // Tool detail renders structured diff & terminal blocks
  await page.getByTestId('process-step-tool-rich-1').click();
  await expect(page.getByTestId('tool-detail-diff')).toBeVisible();
  await expect(page.getByTestId('tool-detail-terminal')).toContainText('12 passed');
  await closeSheet(page, 'step-detail-sheet');

  // Subagent detail lazily fetches acp_subagent_history
  await page.locator('[data-testid^="process-subagent-"]').first().click();
  await expect(page.getByTestId('subagent-history-list')).toContainText('Verified JWT audience check');
  await closeSheet(page, 'step-detail-sheet');
});
