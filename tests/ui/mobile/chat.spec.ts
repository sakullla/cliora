import type { Page } from '@playwright/test';
import { assertNoHorizontalOverflow, baseUrl, closeSheet, expect, installBridge, test } from './fixtures';
import type { HarnessOptions } from './harness';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function openChat(page: Page, options: HarnessOptions = {}) {
  await installBridge(page, { pendingMode: 'none', sessionState: 'ready', ...options });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
}

/** The calls of one method that reached the desktop. */
const calls = (page: Page, method: string) => page.evaluate(
  (name) => (window as any).__MOBILE_TEST__.getRpcLog().filter((call: any) => call.method === name),
  method,
);

/** Events of the main session as the desktop sends them. */
const emit = (page: Page, seq: number, event: Record<string, unknown>) => page.evaluate(
  ([at, data]) => (window as any).__MOBILE_TEST__.emitEvent({
    kind: 'remote_event',
    payload: { host_id: 'host-studio', seq: at, event: { event: 'acp_event', data: {
      session_id: 'acp-main', seq: at, payload: { sessionId: 'acp-main', seq: at, ...data },
    } } },
  }),
  [seq, event] as const,
);

const scrollTop = (page: Page) => page.getByTestId('chat-scroll-container').evaluate((el) => el.scrollTop);
const fromEnd = (page: Page) => page.getByTestId('chat-scroll-container')
  .evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);

async function openSearch(page: Page) {
  await page.getByTestId('chat-menu-btn').click();
  await page.getByTestId('menu-action-search').click();
}

test('composer: named send, stop and queue buttons, slash and mention lists, model and mode behind add', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none', sessionState: 'ready' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  const input = page.getByTestId('chat-composer-input');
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

  // Model and mode
  await page.getByTestId('composer-add-btn').click();
  await page.getByTestId('config-opt-mode').click();
  await page.getByTestId('config-opt-mode-plan').click();
  await expect.poll(async () => (await calls(page, 'acp_set_mode')).length).toBe(1);
  await closeSheet(page, 'composer-add-sheet');

  // Send prompt
  await input.fill('Ship the clean mobile PWA');
  await expect(page.getByTestId('composer-send-btn')).toHaveAccessibleName('发送');
  await page.getByTestId('composer-send-btn').click();
  await expect(input).toHaveValue('');

  // While a turn runs: stop, and with text also queue or steer; stop stays in reach
  await installBridge(page, { pendingMode: 'none', sessionState: 'running' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('composer-stop-btn')).toHaveAccessibleName('停止');
  await expect(page.getByTestId('composer-queue-btn')).toHaveCount(0);
  await page.getByTestId('chat-composer-input').fill('Also check dark theme');
  await expect(page.getByTestId('composer-queue-btn')).toBeVisible();
  await expect(page.getByTestId('composer-steer-toggle')).toBeVisible();
  await expect(page.getByTestId('composer-stop-btn')).toBeEnabled();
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
  await openSearch(page);
  await page.getByTestId('chat-search-input').fill('ALPHA_MARKER_42');
  await expect(page.getByTestId('chat-search-count')).toContainText('1 / 1');
  await expect(page.getByText('Needle keyword ALPHA_MARKER_42')).toBeVisible();

  // Quote to draft appends without overwriting existing user text
  const composer = page.getByTestId('chat-composer-input');
  await composer.fill('Existing note');
  await page.getByTestId('msg-user-m-long-12').click();
  await page.getByTestId('msg-quote-m-long-12').click();
  await expect(composer).toHaveValue(/Existing note[\s\S]*ALPHA_MARKER_42/);
  await page.getByTestId('chat-search-close').click();

  // Search for rich media & subagent items in early turn
  await openSearch(page);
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

test('the header is one line, the idle message box is low, and actions of a message appear on demand', async ({ page }) => {
  await openChat(page);
  const header = page.getByTestId('chat-screen').locator('header');
  expect((await header.boundingBox())!.height).toBeLessThanOrEqual(52);
  expect((await page.getByTestId('chat-composer').boundingBox())!.height).toBeLessThanOrEqual(64);
  await assertNoHorizontalOverflow(page, 'chat');

  // By touch
  await expect(page.getByTestId('msg-copy-m-agent-1')).toHaveCount(0);
  await page.getByTestId('msg-agent-m-agent-1').click();
  await expect(page.getByTestId('msg-copy-m-agent-1')).toBeVisible();
  await expect(page.getByTestId('msg-quote-m-agent-1')).toBeVisible();

  // By keyboard and screen reader
  const toggle = page.getByTestId('msg-toggle-m-agent-1');
  await toggle.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.press('Enter');
  await expect(page.getByTestId('msg-copy-m-agent-1')).toBeVisible();

  // Search, changes and Git are in the menu
  await page.getByTestId('chat-menu-btn').click();
  await expect(page.getByTestId('menu-action-search')).toBeVisible();
  await page.getByTestId('menu-action-changes').click();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();
});

test('closing a session asks first', async ({ page }) => {
  await openChat(page);
  await page.getByTestId('chat-menu-btn').click();
  await page.getByTestId('menu-action-close').click();
  expect(await calls(page, 'acp_close')).toHaveLength(0);
  await page.getByTestId('menu-confirm-close-btn').click();
  await expect.poll(async () => (await calls(page, 'acp_close')).length).toBe(1);
});

const step = (content: string, status: string) => ({ content, status, priority: 'medium' });

test('a plan is one line until every step is completed or skipped, and stays while one has failed', async ({ page }) => {
  await openChat(page, { snapshot: { plan: [step('Read tests', 'completed'), step('Move checks', 'in_progress'), step('Update notes', 'pending')] } });
  const line = page.getByTestId('chat-plan-line');
  await expect(line).toContainText('计划 1/3');
  await expect(line).toContainText('Move checks');
  await line.click();
  await expect(page.getByTestId('chat-plan-sheet').getByRole('listitem')).toHaveCount(3);
  await closeSheet(page, 'chat-plan-sheet');

  await emit(page, 11, { kind: 'plan', entries: [step('Read tests', 'completed'), step('Move checks', 'failed'), step('Update notes', 'completed')] });
  await expect(line).toContainText('1 步失败');
  await emit(page, 12, { kind: 'plan', entries: [step('Read tests', 'completed'), step('Move checks', 'skipped'), step('Update notes', 'completed')] });
  await expect(line).toHaveCount(0);
  await page.getByTestId('chat-menu-btn').click();
  await expect(page.getByTestId('menu-action-plan')).toBeVisible();
});

test('the place in the conversation survives the changes page, and following new content still works after it', async ({ page }) => {
  await openChat(page, { sessionState: 'running', longTimelineCount: 60 });
  await expect.poll(() => fromEnd(page)).toBeLessThanOrEqual(2);
  await page.getByTestId('chat-scroll-container').hover();
  await page.mouse.wheel(0, -900);
  await expect(page.getByTestId('chat-jump-bottom-btn')).toBeVisible();
  // Rows above are measured for the first time while they come into view.
  let place = -1;
  await expect.poll(async () => {
    const before = place;
    place = await scrollTop(page);
    return Math.abs(place - before);
  }).toBeLessThanOrEqual(1);

  await page.getByTestId('chat-changes-btn').click();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();
  await page.getByTestId('changes-back-btn').click();
  await expect.poll(async () => Math.abs(await scrollTop(page) - place)).toBeLessThanOrEqual(2);

  // New content does not move the view of someone who reads
  const chunk = (seq: number) => emit(page, seq, {
    kind: 'chunk', messageId: 'm-stream', role: 'agent', truncated: false, turnId: 'turn-9', subagent: null,
    text: Array.from({ length: 8 }, (_, i) => `Streamed ${seq}.${i}`).join('\n\n') + '\n\n',
  });
  await chunk(11);
  await expect(page.getByTestId('chat-jump-bottom-btn')).toContainText('1');
  expect(Math.abs(await scrollTop(page) - place)).toBeLessThanOrEqual(2);

  // The scroll listener is alive: scrolling to the end by hand follows again, one wheel up stops it
  await page.getByTestId('chat-scroll-container').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(page.getByTestId('chat-jump-bottom-btn')).toHaveCount(0);
  await expect.poll(() => fromEnd(page)).toBeLessThanOrEqual(2);
  await chunk(12);
  await expect(page.getByText('Streamed 12.7')).toBeVisible();
  await expect.poll(() => fromEnd(page)).toBeLessThanOrEqual(2);
  await page.getByTestId('chat-scroll-container').hover();
  await page.mouse.wheel(0, -300);
  await expect(page.getByTestId('chat-jump-bottom-btn')).toBeVisible();
});

test('opening the steps of a turn at the end of the conversation does not move them away', async ({ page }) => {
  await openChat(page, { longTimelineCount: 40, timeline: [{
    kind: 'message', id: 'm-ask', role: 'user', text: 'Read the files', truncated: false, turnId: 'turn-end', subagent: null,
  }, ...Array.from({ length: 6 }, (_, i) => ({
    kind: 'tool', id: `tool-end-${i}`, callId: `call-end-${i}`, title: `Read file-${i}.ts`, toolKind: 'read', status: 'completed',
    content: [], locations: [], rawInput: null, output: null, capabilities: [], turnId: 'turn-end', subagent: null, permission: null,
  })), { kind: 'message', id: 'm-end', role: 'agent', text: 'Done.', truncated: false, turnId: 'turn-end', subagent: null }] });
  await expect.poll(() => fromEnd(page)).toBeLessThanOrEqual(2);
  const toggle = page.locator('[data-testid^="process-toggle-"]').last();
  await expect(toggle).toBeInViewport();
  expect(await scrollTop(page)).toBeGreaterThan(0);
  const before = (await toggle.boundingBox())!.y;
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  // Rows are measured over some frames; nothing may move in that time.
  await page.waitForTimeout(400);
  expect(Math.abs((await toggle.boundingBox())!.y - before)).toBeLessThanOrEqual(2);
});

test('an input method that is composing does not send', async ({ page }) => {
  await openChat(page);
  const input = page.getByTestId('chat-composer-input');
  await input.fill('ni hao');
  await input.dispatchEvent('compositionstart');
  await input.press('Control+Enter');
  await expect(input).toHaveValue('ni hao');
  expect(await calls(page, 'acp_send_prompt')).toHaveLength(0);
  await input.dispatchEvent('compositionend');
  await input.press('Control+Enter');
  await expect(input).toHaveValue('');
  expect(await calls(page, 'acp_send_prompt')).toHaveLength(1);
});

test('stop, then force stop after three seconds', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', sessionState: 'running' });
  await page.clock.install();
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('composer-stop-btn').click();
  await expect.poll(async () => (await calls(page, 'acp_stop_turn')).length).toBe(1);
  await emit(page, 11, { kind: 'status', status: {
    state: 'stopping', foreground: { state: 'running', actionTurnId: 'turn-1' }, background: { known: false, items: [] },
    pending: [], lastTurnReason: '', endReason: '',
  } });
  await page.clock.runFor(1000);
  await expect(page.getByTestId('composer-force-stop-btn')).toHaveCount(0);
  await page.clock.runFor(3000);
  await page.getByTestId('composer-force-stop-btn').click();
  await expect.poll(async () => (await calls(page, 'acp_force_stop')).length).toBe(1);
});

test('queued messages can be edited, moved and removed', async ({ page }) => {
  await openChat(page, { sessionState: 'running', initialQueue: [{ id: 'q-1', text: 'First' }, { id: 'q-2', text: 'Second' }] });
  await page.getByTestId('composer-queue-strip').click();
  await page.getByTestId('queue-open-q-1').click();
  await page.getByTestId('queue-edit-q-1').click();
  await page.getByTestId('queue-edit-input-q-1').fill('First, changed');
  await page.getByTestId('queue-save-q-1').click();
  await expect(page.getByTestId('queue-item-q-1')).toContainText('First, changed');
  await page.getByTestId('queue-down-q-1').click();
  await expect(page.locator('[data-testid^="queue-item-"]').first()).toContainText('Second');
  await page.getByTestId('queue-remove-q-1').click();
  await expect(page.getByTestId('queue-item-q-1')).toHaveCount(0);
});

test('a picture and the text of a draft stay while a request is answered', async ({ page }) => {
  await installBridge(page, { pendingMode: 'access' });
  await page.goto(baseUrl);
  await page.getByTestId('pending-item-attn-1').click();
  await expect(page.getByTestId('approval-dock-card')).toBeVisible();
  await expect(page.getByTestId('chat-composer')).toHaveCount(0);

  await page.getByTestId('approval-write-btn').click();
  await page.getByTestId('chat-composer-input').fill('After this, update the notes');
  await page.getByTestId('composer-image-input').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByTestId('composer-image-strip').locator('img')).toHaveCount(1);
  await page.getByTestId('approval-return-btn').click();
  await expect(page.getByTestId('chat-composer')).toHaveCount(0);

  await page.waitForTimeout(350); // Taps are ignored for 300 ms after the request appears.
  await page.getByTestId('access-allow-once-req-acc-1').click();
  await expect(page.getByTestId('approval-dock-card')).toHaveCount(0);
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('After this, update the notes');
  await expect(page.getByTestId('composer-image-strip').locator('img')).toHaveCount(1);
});
