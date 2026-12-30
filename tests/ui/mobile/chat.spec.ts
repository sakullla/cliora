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
  await expect(page.getByTestId('send-pending-status')).toContainText('没有相同的正文');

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
  // Without the short replies the box is as low as it was before there were any.
  await page.addInitScript(() => localStorage.setItem('cliora.mobile.quickReplies', '{"enabled":false,"items":null}'));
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

test('a long draft with pictures and a queue keeps both send modes and the conversation above the keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await openChat(page, {
    mockVisualViewport: true, sessionState: 'running', initialQueue: [{ id: 'q-1', text: 'Read this' }],
    snapshot: {
      plan: [step('Review the plan', 'in_progress'), step('Fix the tests', 'pending')],
      background: { known: true, items: [{ kind: 'tool', id: 'bg', title: 'Read code', state: 'running', session: null }] },
    },
  });
  const input = page.getByTestId('chat-composer-input');
  const draft = 'Keep a few lines of text here.\n'.repeat(10);
  await page.getByTestId('composer-image-input').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByTestId('composer-image-strip').locator('img')).toHaveCount(1);
  await input.fill(draft);
  for (const height of [340, 268, 640]) {
    await page.evaluate(h => (window as any).__SET_VISUAL_VIEWPORT__(h), height);
    await expect.poll(() => page.getByTestId('chat-screen').evaluate(el => el.clientHeight)).toBe(height);
    const boxes = await page.evaluate(() => Object.fromEntries([
      'chat-scroll-container', 'composer-queue-strip', 'composer-steer-toggle', 'composer-mode-queue',
      'composer-image-strip', 'chat-composer-input', 'composer-queue-btn', 'composer-stop-btn',
    ].map(id => {
      const el = document.querySelector(`[data-testid="${id}"]`)!;
      const { top, bottom, height, left, right } = el.getBoundingClientRect();
      return [id, { top, bottom, height, left, right }];
    })));
    expect(boxes['chat-scroll-container'].height, JSON.stringify(boxes)).toBeGreaterThanOrEqual(54);
    for (const box of Object.values(boxes)) {
      expect(box.top).toBeGreaterThanOrEqual(0);
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.bottom).toBeLessThanOrEqual(height);
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(360);
    }
    await expect(input).toHaveValue(draft);
  }
  await page.getByTestId('chat-plan-line').click();
  await expect(page.getByTestId('chat-plan-sheet')).toBeVisible();
  await closeSheet(page, 'chat-plan-sheet');
  await page.getByTestId('composer-steer-toggle').click();
  await expect(page.getByTestId('composer-steer-toggle')).toHaveAttribute('aria-checked', 'true');
  await expect(input).toHaveValue(draft);
});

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
  expect(await calls(page, 'acp_queue_remove')).toHaveLength(0);
  await page.getByTestId('queue-remove-confirm').click();
  await expect(page.getByTestId('queue-item-q-1')).toHaveCount(0);
});

test('the queue shows attachment-only and computer edits, pauses, preserves whitespace and rescues a changed edit', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await openChat(page, {
    sessionState: 'running', mockVisualViewport: true,
    initialQueue: [
      { id: 'pic', text: '', attachments: [{ kind: 'image', name: 'layout.png' }] },
      { id: 'q2', text: 'From my computer', editing: true },
    ],
  });
  const draft = page.getByTestId('chat-composer-input');
  await draft.fill('Draft');
  await page.getByTestId('composer-queue-strip').click();
  const pause = page.getByTestId('queue-pause-toggle-btn');
  await pause.click();
  await expect(pause).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('queue-open-q2').click();
  await expect(page.getByTestId('queue-edit-q2')).toHaveCount(0);
  const picture = page.getByTestId('queue-open-pic');
  await expect(picture).toContainText('layout.png');
  await picture.click();
  const edit = page.getByTestId('queue-edit-pic');
  const input = page.getByTestId('queue-edit-input-pic');
  await edit.click();
  await input.fill('  Check this\n');
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(290));
  const save = page.getByTestId('queue-save-pic');
  await expect.poll(async () => {
    const box = (await save.boundingBox())!;
    return box.y + box.height;
  }).toBeLessThanOrEqual(290);
  await input.press('Control+Enter');
  await expect(picture).toContainText('Check this');
  expect((await calls(page, 'acp_queue_update'))[0].params.text).toBe('  Check this\n');
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(640));
  await edit.click();
  await input.fill('Latest text');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('queue-discard')).toBeVisible();
  await page.getByTestId('chat-queue-sheet').getByRole('button', { name: '继续编辑' }).click();
  await expect(input).toHaveValue('Latest text');
  await emit(page, 30, { kind: 'queue', queue: { items: [], paused: false, error: '' } });
  await page.getByTestId('queue-recover').click();
  await expect(draft).toHaveValue('Draft\n\nLatest text');
  expect(await calls(page, 'acp_queue_update')).toHaveLength(1);
  expect(await calls(page, 'acp_queue_send_now')).toHaveLength(0);
});

test('thumbnails open a gallery, including at their center, and remove is a separate target', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await openChat(page);
  await page.getByTestId('chat-composer-input').fill('A draft');
  await page.getByTestId('composer-image-input').setInputFiles([
    { name: 'review.png', mimeType: 'image/png', buffer: PNG },
    { name: 'next.png', mimeType: 'image/png', buffer: PNG },
  ]);
  const strip = page.getByTestId('composer-image-strip');
  const preview = strip.getByRole('button', { name: /预览图片 review/ });
  const remove = strip.getByRole('button', { name: /移除图片 review/ });
  await expect(strip.locator('img')).toHaveCount(2);
  const a = (await preview.boundingBox())!;
  const b = (await remove.boundingBox())!;
  expect(a.x + a.width).toBeLessThanOrEqual(b.x);
  expect(Math.min(a.width, a.height, b.width, b.height)).toBeGreaterThanOrEqual(44);
  await preview.locator('img').click();
  const box = page.getByTestId('media-lightbox');
  await expect(box).toContainText('review.png');
  await expect(page.getByTestId('media-lightbox-close')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(box).toContainText('next.png');
  await expect(box).toContainText('2 / 2');
  await page.getByTestId('media-zoom-in').click();
  await expect(page.getByTestId('media-zoom-reset')).toHaveText('125%');
  await page.getByTestId('media-previous').click();
  await expect(box).toContainText('review.png');
  await expect(page.getByTestId('media-zoom-reset')).toHaveText('100%');
  await page.mouse.move(280, 250);
  await page.mouse.down();
  await page.mouse.move(95, 247, { steps: 6 });
  await page.mouse.up();
  await expect(box).toContainText('next.png');
  await page.keyboard.press('Escape');
  await expect(preview).toBeFocused();
  await expect(strip.locator('img')).toHaveCount(2);
  await remove.click();
  await expect(strip.locator('img')).toHaveCount(1);
  await expect(strip).toContainText('next.png');
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('A draft');
  expect(await calls(page, 'acp_send_prompt')).toHaveLength(0);
  await assertNoHorizontalOverflow(page, 'image-strip');
});

for (const run of [false, true]) {
  test(`a picture being read blocks ${run ? 'queueing' : 'sending'} and cancellation cannot append it later`, async ({ page }) => {
    await page.addInitScript(() => {
      const read = FileReader.prototype.readAsDataURL;
      const held: Array<() => void> = [];
      FileReader.prototype.readAsDataURL = function (file) { held.push(() => read.call(this, file)); };
      (window as any).finishReading = () => { for (const next of held.splice(0)) next(); };
    });
    await openChat(page, { sessionState: run ? 'running' : 'ready' });
    const method = run ? 'acp_queue_add' : 'acp_send_prompt';
    const input = page.getByTestId('chat-composer-input');
    const send = page.getByTestId(run ? 'composer-queue-btn' : 'composer-send-btn');
    const files = page.getByTestId('composer-image-input');
    await input.fill('Include this');
    await files.setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: PNG });
    await expect(send).toBeDisabled();
    await input.press('Control+Enter');
    await page.getByTestId('composer-image-processing').getByRole('button').click();
    await expect(send).toBeEnabled();
    await files.setInputFiles({ name: 'actual.png', mimeType: 'image/png', buffer: PNG });
    await expect(send).toBeDisabled();
    await page.evaluate(() => (window as any).finishReading());
    const strip = page.getByTestId('composer-image-strip');
    await expect(strip).toContainText('actual.png');
    await expect(strip.locator('img')).toHaveCount(1);
    expect(await calls(page, method)).toHaveLength(0);
    await send.click();
    await expect.poll(() => calls(page, method)).toHaveLength(1);
    const [delivery] = await calls(page, method);
    expect(delivery.params.attachments).toHaveLength(1);
  });
}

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

/** Keeps back the answers of a method until `release`; the desktop has done its part by then. */
async function holdAnswers(page: Page) {
  await page.addInitScript(() => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    const held = new Map<string, Array<() => void>>();
    (window as any).__HOLD__ = {
      start: (call: string) => held.set(call, []),
      count: (call: string) => held.get(call)?.length ?? 0,
      release: (call: string) => {
        held.get(call)?.forEach((go) => go());
        held.delete(call);
      },
    };
    bridge.invoke = async (cmd: string, args: any) => {
      const { method, params } = args?.request ?? {};
      const waiting = held.get(method) ?? held.get(`${method}:${params?.session_id}`);
      const result = await invoke(cmd, args);
      if (waiting) await new Promise<void>((go) => waiting.push(go));
      return result;
    };
  });
}
const hold = (page: Page, call: string) => page.evaluate((name) => (window as any).__HOLD__.start(name), call);
const heldBack = (page: Page, call: string) => expect.poll(
  () => page.evaluate((name) => (window as any).__HOLD__.count(name), call),
).toBeGreaterThan(0);
const release = (page: Page, call: string) => page.evaluate((name) => (window as any).__HOLD__.release(name), call);

/** Two conversations beside the list of a wide window. */
async function openWide(page: Page, options: HarnessOptions = {}) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installBridge(page, { pendingMode: 'none', sessionState: 'ready', extraSessions: 1, ...options });
  await holdAnswers(page);
  await page.goto(baseUrl);
  await switchTo(page, 'acp-main');
}
/** Also while a sheet is open: a notification leads to another conversation at any time. */
async function switchTo(page: Page, id: string) {
  await page.getByTestId(`conversation-row-${id}`).dispatchEvent('click');
  await expect(page.getByTestId('chat-title')).toContainText(id === 'acp-main' ? 'Authz Refactor' : 'Fix the flaky upload test');
}

test('the file and command buttons keep the caret and cancel without inserting a temporary token', async ({ page }) => {
  await openChat(page);
  const input = page.getByTestId('chat-composer-input');
  const choose = async (kind: string) => {
    await page.getByTestId('composer-add-btn').click();
    await page.getByTestId('composer-' + kind + '-btn').click();
    await expect(page.getByTestId('composer-picker')).toBeVisible();
  };
  await input.fill('先检查再测试');
  await input.evaluate((el: HTMLTextAreaElement) => { el.setSelectionRange(3, 3); });
  await choose('mention');
  await expect(input).toHaveValue('先检查再测试');
  await page.getByTestId('composer-picker-close').click();
  await expect(input).toHaveValue('先检查再测试');
  await choose('mention');
  const search = page.getByTestId('composer-picker-input');
  await search.fill('auth');
  await page.getByTestId('mention-file-src/authz.rs').click();
  await expect(input).toHaveValue('先检查 @src/authz.rs 再测试');
  await choose('command');
  await search.fill('compact');
  await search.press('Enter');
  await expect(input).toHaveValue('/compact 先检查 @src/authz.rs 再测试');
  expect(await calls(page, 'acp_send_prompt')).toHaveLength(0);
});

test('inline mentions never accept an earlier file list, recover errors and quote paths', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.addInitScript(() => {
    const win = window as any;
    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd: string, args: any) => {
      const result = await invoke(cmd, args);
      if (cmd === 'mobile_send_rpc' && args.request.method === 'acp_list_files') {
        const q = args.request.params.query;
        if (q === 'slow') await new Promise(resolve => { win.done = resolve; });
        if (q === 'final' && !win.failedOnce) {
          win.failedOnce = true;
          throw { message: 'Try later', code: 'internal_error' };
        }
        result.payload.files.files = [q + '/test file.rs'];
      }
      return result;
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  const input = page.getByTestId('chat-composer-input');
  await input.fill('Check @first');
  await expect(page.getByTestId('mention-file-first/test file.rs')).toBeVisible();
  await input.fill('Check @slow');
  await expect(page.getByTestId('mention-file-first/test file.rs')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => typeof (window as any).done)).toBe('function');
  await input.fill('Check @final');
  await page.getByTestId('composer-files-retry').click();
  await expect(page.getByTestId('mention-file-final/test file.rs')).toBeVisible();
  await page.evaluate(() => (window as any).done());
  await input.dispatchEvent('compositionstart');
  await expect(page.getByTestId('mention-menu')).toHaveCount(0);
  await input.dispatchEvent('compositionend');
  await expect(page.getByTestId('mention-file-final/test file.rs')).toBeVisible();
  await input.press('Enter');
  await expect(input).toHaveValue('Check @"final/test file.rs" ');
});

test('a changed template needs another selection, and cancelling a delayed insert leaves the draft alone', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.addInitScript(() => {
    const win = window as any;
    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    let reads = 0;
    bridge.invoke = async (cmd: string, args: any) => {
      const result = await invoke(cmd, args);
      if (cmd === 'mobile_send_rpc' && args.request.method === 'prompts_get') {
        if (++reads === 1) result.payload.updated_at++;
        if (reads === 2) await new Promise(resolve => { win.reply = resolve; });
      }
      return result;
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  const input = page.getByTestId('chat-composer-input');
  await input.fill('Keep my draft');
  const open = async () => {
    await page.getByTestId('composer-add-btn').click();
    await page.getByTestId('composer-prompts-btn').click();
  };
  await open();
  const option = page.getByTestId('prompt-insert-tpl-sec');
  await expect(option).not.toContainText('cliora-secret:');
  await option.click();
  const sheet = page.getByTestId('prompt-picker-sheet');
  await expect(sheet.getByRole('alert')).toBeVisible();
  await expect(option).toBeDisabled();
  await expect(input).toHaveValue('Keep my draft');
  await sheet.getByRole('alert').getByRole('button').click();
  await option.click();
  await expect.poll(() => page.evaluate(() => typeof (window as any).reply)).toBe('function');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await page.evaluate(() => (window as any).reply());
  await open();
  await expect(input).toHaveValue('Keep my draft');
  await option.click();
  await expect(input).toHaveValue(/^Keep my draft\nRun deploy with token/);
});

test('a prompt that arrives after another conversation was opened goes into the draft it was chosen for', async ({ page }) => {
  await openWide(page);
  const input = page.getByTestId('chat-composer-input');
  await input.fill('First draft');
  await page.getByTestId('composer-add-btn').click();
  await page.getByTestId('composer-prompts-btn').click();
  await hold(page, 'prompts_get');
  await page.getByTestId('prompt-insert-tpl-sec').click();
  await heldBack(page, 'prompts_get');
  await switchTo(page, 'acp-extra-1');
  await expect(page.getByTestId('prompt-picker-sheet')).toHaveCount(0);
  await input.fill('Second draft');
  await release(page, 'prompts_get');
  await switchTo(page, 'acp-main');
  await expect(input).toHaveValue(/^First draft\nRun deploy with token/);
  await switchTo(page, 'acp-extra-1');
  await expect(input).toHaveValue('Second draft');
});

test('the result of a delivery check stays in its conversation', async ({ page }) => {
  await openWide(page, { rpcErrors: { acp_send_prompt: { code: 'timeout', message: 'Request timed out' } } });
  const sendUnknown = async (text: string) => {
    await page.getByTestId('chat-composer-input').fill(text);
    await page.getByTestId('composer-send-btn').click();
    await expect(page.getByTestId('send-pending-bar')).toBeVisible();
  };
  await sendUnknown('First message');
  await switchTo(page, 'acp-extra-1');
  await sendUnknown('Second message');
  await switchTo(page, 'acp-main');
  await hold(page, 'acp_get_snapshot:acp-main');
  await page.getByTestId('send-pending-check-btn').click();
  await heldBack(page, 'acp_get_snapshot:acp-main');
  await switchTo(page, 'acp-extra-1');
  await expect(page.getByTestId('send-pending-check-btn')).toBeEnabled();
  const untold = await page.getByTestId('send-pending-status').textContent();
  await release(page, 'acp_get_snapshot:acp-main');
  // A result would show within a few frames.
  await page.waitForTimeout(200);
  await expect(page.getByTestId('send-pending-bar')).toBeVisible();
  await expect(page.getByTestId('send-pending-status')).toHaveText(untold!);
});

test('draft, picture, queue, reading place and the changes beside it are there again after another conversation', async ({ page }) => {
  await openWide(page, { longTimelineCount: 120, sessionState: 'running', initialQueue: [{ id: 'q-1', text: 'Queued here' }] });
  const input = page.getByTestId('chat-composer-input');
  await input.fill('Unsent words');
  await page.getByTestId('composer-image-input').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByTestId('composer-image-strip').locator('img')).toHaveCount(1);
  await page.getByTestId('chat-changes-btn').click();
  await expect(page.getByTestId('chat-changes-pane')).toBeVisible();
  await page.getByTestId('chat-scroll-container').hover();
  // Rows are measured on the way up, so their real heights differ from the estimate.
  for (let i = 0; i < 6; i += 1) {
    await page.mouse.wheel(0, -500);
    await page.waitForTimeout(60);
  }
  const place = () => page.getByTestId('chat-scroll-container').evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll('[data-index]')].find((one) => one.getBoundingClientRect().bottom > top)!;
    return { index: Number(row.getAttribute('data-index')), y: Math.round(row.getBoundingClientRect().top - top) };
  });
  const before = await place();
  expect(before.index).toBeGreaterThan(5);

  await switchTo(page, 'acp-extra-1');
  await expect(page.getByTestId('chat-changes-pane')).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(page.getByTestId('composer-image-strip')).toHaveCount(0);
  await input.fill('Other words');

  await switchTo(page, 'acp-main');
  await expect(input).toHaveValue('Unsent words');
  await expect(page.getByTestId('composer-image-strip').locator('img')).toHaveCount(1);
  await expect(page.getByTestId('composer-queue-strip')).toBeVisible();
  await expect.poll(async () => (await place()).index).toBe(before.index);
  await expect.poll(async () => Math.abs((await place()).y - before.y)).toBeLessThanOrEqual(2);

  // The same after a visit to the home page.
  await page.getByTestId('chat-back-btn').click();
  await expect(page.getByTestId('chat-screen')).toHaveCount(0);
  await switchTo(page, 'acp-main');
  await expect(page.getByTestId('chat-changes-pane')).toBeVisible();
  await expect.poll(async () => (await place()).index).toBe(before.index);
  await expect.poll(async () => Math.abs((await place()).y - before.y)).toBeLessThanOrEqual(2);
  await page.getByTestId('chat-changes-btn').click();
  await page.getByTestId('chat-back-btn').click();
  await switchTo(page, 'acp-main');
  await expect(input).toBeVisible();
  await expect(page.getByTestId('chat-changes-pane')).toHaveCount(0);
});

/** Speech recognition that hears what the test says. */
const installSpeech = (page: Page) => page.addInitScript(() => {
  (window as any).SpeechRecognition = class {
    onresult: any; onerror: any; onend: any;
    start() { (window as any).__SPEECH__ = this; }
    stop() { this.onend?.(); }
    abort() {}
  };
  (window as any).__HEAR__ = (transcript: string, isFinal: boolean) => (window as any).__SPEECH__
    .onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal })] });
});
const hear = (page: Page, text: string, final = false) =>
  page.evaluate(([words, isFinal]) => (window as any).__HEAR__(words, isFinal), [text, final] as const);

test('a request that comes while speech is heard waits as one line, and no word is lost', async ({ page }) => {
  await installSpeech(page);
  await openChat(page, { sessionState: 'running' });
  await page.getByTestId('composer-add-btn').click();
  await page.getByTestId('composer-add-voice-btn').click();
  await hear(page, 'please also check');
  await expect(page.getByTestId('voice-interim-text')).toHaveText('please also check');

  await emit(page, 20, { kind: 'tool', call: {
    kind: 'tool', id: 'tool-late', callId: 'tool-late', title: 'Run', toolKind: 'execute', status: 'pending', content: [],
    locations: [], rawInput: '{"command":"npm test"}', output: null, capabilities: [], turnId: 'turn-1', subagent: null,
    permission: { requestId: 'late', turnId: 'turn-1', options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] },
  } });
  await emit(page, 21, { kind: 'pending', pending: ['late'] });
  await expect(page.getByTestId('approval-return-btn')).toBeVisible();
  await expect(page.getByTestId('voice-interim-text')).toHaveText('please also check');
  await hear(page, 'please also check the notes', true);
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('please also check the notes');

  // The request is opened in the middle of the next words.
  await hear(page, 'and the tests');
  await page.getByTestId('approval-return-btn').click();
  await expect(page.getByTestId('approval-dock-card')).toBeVisible();
  await page.getByTestId('approval-write-btn').click();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('please also check the notes and the tests');
});

test('words that were heard stay in the draft when the conversation is left', async ({ page }) => {
  await installSpeech(page);
  await openChat(page);
  await page.getByTestId('composer-voice-btn').click();
  await hear(page, 'remember this');
  await expect(page.getByTestId('voice-interim-text')).toHaveText('remember this');
  await page.getByTestId('chat-back-btn').click();
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('remember this');
});

for (const { how, method, state } of [
  { how: 'sent', method: 'acp_send_prompt', state: 'ready' },
  { how: 'queued', method: 'acp_queue_add', state: 'running' },
] as const) {
  test(`a message that could not be ${how} says why: an old computer in words, a reason of the computer as it is`, async ({ page }) => {
    await openChat(page, { sessionState: state });
    await page.evaluate((name) => {
      const win = window as any;
      const invoke = win.__CLIORA_MOBILE_BRIDGE__.invoke;
      win.__CLIORA_MOBILE_BRIDGE__.invoke = async (cmd: string, args: any) => {
        if (args?.request?.method === name) throw win.refusal;
        return invoke(cmd, args);
      };
    }, method);
    const submit = async (message: string) => {
      await page.evaluate((value) => { (window as any).refusal = { code: 'invalid_request', message: value }; }, message);
      await page.getByTestId('chat-composer-input').fill('Go on');
      await page.getByTestId(state === 'ready' ? 'composer-send-btn' : 'composer-queue-btn').click();
    };
    const toast = page.getByTestId('mobile-toast');
    await submit('Invalid wire request payload: unknown variant `x`');
    await expect(toast).toBeVisible();
    await expect(toast).not.toContainText('wire request');
    await expect(toast).toContainText('电脑');
    await submit('队列已满，请先移除一条');
    await expect(toast).toContainText('队列已满，请先移除一条');
    await expect(page.getByTestId('chat-composer-input')).toHaveValue('Go on');
  });
}

test('a line lost during an action is told in words, a reason of the computer as it is', async ({ page }) => {
  await openChat(page, { rpcErrors: { acp_compact: { code: 'internal_error', message: 'heartbeat timeout', retryable: true },
    acp_set_archived: { code: 'internal_error', message: '归档失败：磁盘已满', retryable: false } } });
  await page.getByTestId('chat-menu-btn').click();
  await page.getByTestId('menu-action-compact').click();
  await expect(page.getByTestId('mobile-toast')).toHaveText(/^没有收到电脑的回应，请稍后再试。/);
  await page.getByTestId('menu-action-archive').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('归档失败：磁盘已满');
});

test('chat ACP upgrades: suggestions chips, background tasks stop, compaction summary, failed turn retry, fork from message, search mark, wrap toggle, and high-context bar', async ({
  page,
}) => {
  const longCode = 'const veryLongIdentifierNameForMobileCodeWrapCheck = computeMobileChatLayoutWidth(viewportWidth, safeAreaInsets);';
  await openChat(page, {
    snapshot: {
      suggestions: [
        { label: 'Run full test suite', prompt: 'Run npm test and fix any failing assertions' },
        { label: 'Summarize changes', prompt: 'Summarize the diff in three bullet points' },
      ],
      background: {
        known: true,
        items: [
          { kind: 'terminal', id: 'bg-term-1', title: 'npm run dev', state: 'running', session: null },
          { kind: 'tool', id: 'bg-tool-done', title: 'Index symbols', state: 'completed', session: null },
        ],
      },
      terminals: [
        {
          terminalId: 'bg-term-1',
          command: 'npm run dev',
          cwd: '/srv/project/cliora',
          output: 'Server ready on :1420',
          truncated: false,
          released: false,
          agentOwned: false,
          exitStatus: null,
        },
      ],
      info: {
        title: 'Upgrade Mobile Chat',
        updatedAt: '2026-12-29T10:00:00.000Z',
        usage: { used: 168000, size: 200000 },
      },
      agent: {
        protocolVersion: 1,
        agentInfo: null,
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
        sessionCapabilities: { list: true, resume: true, delete: false, close: true, fork: true },
        loadSession: false,
        authMethods: [],
        systemPrompt: { append: false, override: false },
        logout: false,
      },
    },
    timeline: [
      {
        kind: 'compaction',
        id: 'cmp-1',
        compactionId: 'cmp-1',
        status: 'completed',
        summary: 'Compacted earlier authz refactor context with **COMPACT_KEY_99**.',
        progress: null,
        turnId: 'turn-1',
      },
      {
        kind: 'message',
        id: 'm-user-forkable',
        role: 'user',
        text: 'Verify retry and ~~legacy~~ markdown',
        truncated: false,
        turnId: 'turn-2',
        subagent: null,
        protocolBound: true,
      },
      {
        kind: 'message',
        id: 'm-agent-rich',
        role: 'agent',
        text: `Here is ~~removed~~ prose with SEARCH_NEEDLE_77.\n\n---\n\n\`\`\`ts\n${longCode}\n\`\`\``,
        truncated: false,
        turnId: 'turn-2',
        subagent: null,
      },
      {
        kind: 'turn',
        id: 'turn-fail-2',
        turnId: 'turn-2',
        reason: 'failed',
      },
    ],
  });

  // 1. Background tasks line & sheet stop RPC
  const bgLine = page.getByTestId('chat-background-line');
  await expect(bgLine).toBeVisible();
  await expect(bgLine).toContainText('后台任务 2');
  await expect(bgLine).toContainText('1 个运行中');
  await bgLine.click();
  await expect(page.getByTestId('chat-background-sheet')).toBeVisible();
  await page.getByTestId('bg-stop-bg-term-1').click();
  await expect.poll(async () => (await calls(page, 'acp_kill_terminal')).length).toBe(1);
  await closeSheet(page, 'chat-background-sheet');

  // 2. Compaction timeline divider + expandable summary
  await expect(page.getByTestId('compaction-cmp-1')).toBeVisible();
  await page.getByTestId('compaction-toggle-cmp-1').click();
  await expect(page.getByTestId('compaction-summary-cmp-1')).toContainText('COMPACT_KEY_99');

  // 3. Code block wrap toggle & strikethrough + hr rendering
  const wrapBtn = page.getByTestId('code-wrap-btn').first();
  await expect(wrapBtn).toHaveAttribute('aria-pressed', 'false');
  await wrapBtn.click();
  await expect(wrapBtn).toHaveAttribute('aria-pressed', 'true');

  // 4. Assistant Markdown search highlighting (<mark>)
  await openSearch(page);
  await page.getByTestId('chat-search-input').fill('SEARCH_NEEDLE_77');
  await expect(page.getByTestId('chat-search-count')).toContainText('1 / 1');
  await expect(page.locator('[data-testid="msg-agent-m-agent-rich"] mark')).toHaveText('SEARCH_NEEDLE_77');
  await page.getByTestId('chat-search-close').click();

  // 5. High-context (>=80%) proactive bar -> one-tap compact & dismiss
  const contextBar = page.getByTestId('chat-context-high-bar');
  await expect(contextBar).toBeVisible();
  await expect(contextBar).toContainText('84%');
  await page.getByTestId('chat-context-compact-btn').click();
  await expect.poll(async () => (await calls(page, 'acp_compact')).length).toBe(1);
  await page.getByTestId('chat-context-dismiss-btn').click();
  await expect(contextBar).toHaveCount(0);

  // 6. Follow-up suggestion chip fills draft without auto-sending
  const composer = page.getByTestId('chat-composer-input');
  await expect(page.getByTestId('composer-suggestions')).toBeVisible();
  await page.getByTestId('composer-suggestion-0').click();
  await expect(composer).toHaveValue('Run npm test and fix any failing assertions');
  expect(await calls(page, 'acp_send_prompt')).toHaveLength(0);
  // The caret is placed a frame after the text. Filling before that would append to the suggestion.
  await expect(composer).toBeFocused();

  // 7. Slash menu keyboard navigation (ArrowDown + Enter)
  await composer.fill('/');
  await expect(page.getByTestId('slash-menu')).toBeVisible();
  await composer.press('ArrowDown');
  await composer.press('Enter');
  await expect(composer).toHaveValue(/^\/\S+ /);
  await composer.fill('');

  // 8. Failed turn Edit & Retry fills draft, and one-tap Retry sends prompt
  await page.getByTestId('turn-edit-retry-btn').click();
  await expect(composer).toHaveValue('Verify retry and ~~legacy~~ markdown');
  await composer.fill('');
  await page.getByTestId('turn-retry-btn').click();
  await expect.poll(async () => (await calls(page, 'acp_send_prompt')).length).toBe(1);

  // 9. Fork from a protocolBound user message passes message_id
  await page.getByTestId('msg-user-m-user-forkable').click();
  await page.getByTestId('msg-fork-m-user-forkable').click();
  await expect.poll(async () => (await calls(page, 'acp_fork_session')).length).toBe(1);
  const forkCalls = await calls(page, 'acp_fork_session');
  expect(forkCalls[0].params.message_id).toBe('m-user-forkable');

  await assertNoHorizontalOverflow(page, 'chat-acp-upgrades');
});

test('run status line reflects live running and compacting phases and disappears when idle', async ({ page }) => {
  await openChat(page, { sessionState: 'running' });
  await expect(page.getByTestId('chat-run-status')).toBeVisible();

  await emit(page, 30, {
    kind: 'item',
    item: {
      kind: 'compaction',
      id: 'cmp-live',
      compactionId: 'cmp-live',
      status: 'running',
      summary: '',
      truncated: false,
      progress: 42,
      turnId: 'turn-1',
    },
  });
  await expect(page.getByTestId('chat-run-status')).toHaveAttribute('data-phase', 'compacting');
  await expect(page.getByTestId('chat-run-status')).toContainText('42');

  await emit(page, 31, {
    kind: 'item',
    item: {
      kind: 'compaction',
      id: 'cmp-live',
      compactionId: 'cmp-live',
      status: 'completed',
      summary: 'Done',
      truncated: false,
      progress: null,
      turnId: 'turn-1',
    },
  });
  await emit(page, 32, {
    kind: 'status',
    status: {
      state: 'ready',
      foreground: { state: 'idle', stopReason: null, insertion: { state: 'none', messageId: null, idempotencyKey: null } },
      background: { known: false, items: [] },
      pending: [],
      lastTurnReason: 'end_turn',
      endReason: '',
    },
  });
  await expect(page.getByTestId('chat-run-status')).toHaveCount(0);
});

test('search reveals a collapsed step, locates a deep match and keeps it selected while replies arrive', async ({ page }) => {
  await openChat(page, { longTimelineCount: 72, sessionState: 'running', timeline: [
    { kind: 'message', role: 'user', id: 'm-late-ask', turnId: 'turn-late', subagent: null, text: 'Check the docs', truncated: false },
    { kind: 'message', role: 'agent', id: 'm-late-reply', turnId: 'turn-late', subagent: null, truncated: false,
      text: 'An initial paragraph.\n\n'.repeat(80) + 'Deep match phrase\n\n' + 'A final paragraph.\n\n'.repeat(30) },
  ] });
  await openSearch(page);
  const search = page.getByTestId('chat-search-input');
  const active = page.getByTestId('chat-timeline').locator('[data-search-active]');
  await search.fill('policy');
  await expect(active.locator('[data-testid^="process-toggle-"]')).toHaveAttribute('aria-expanded', 'false');
  await expect(active.locator('mark').first()).toBeInViewport();
  await page.getByTestId('chat-search-next').click();
  await expect(active).toContainText('verified policy boundaries');
  await search.fill('Deep match');
  await expect(active.locator('mark').first()).toBeInViewport();
  await emit(page, 11, {
    kind: 'chunk', messageId: 'm-later', role: 'agent', turnId: 'turn-stream', truncated: false, subagent: null,
    text: 'Deep match arrives again.',
  });
  await expect(page.getByTestId('chat-search-count')).toContainText('1 / 2');
  await expect(active).toContainText('Deep match phrase');
  await expect(active.locator('mark').first()).toBeInViewport();
  await page.getByTestId('chat-search-next').click();
  await expect(active).toContainText('arrives again');
  await expect(active.locator('mark').first()).toBeInViewport();
});

test('the chat title opens the current turn and finds prompts past the excerpt or by number', async ({ page }) => {
  await openChat(page, { longTimelineCount: 120, timeline: [
    { kind: 'message', role: 'user', id: 'm-last', turnId: 'turn-last', subagent: null,
      text: 'Context for the question. '.repeat(15) + 'Search past excerpt', truncated: false },
  ] });
  const title = page.getByTestId('chat-title-details');
  const sheet = page.getByTestId('turn-outline-sheet');
  const search = page.getByTestId('outline-search');
  await expect.poll(() => fromEnd(page)).toBeLessThanOrEqual(2);
  await title.click();
  await expect(sheet.locator('[aria-current]')).toBeInViewport();
  await search.fill('past excerpt');
  await expect(sheet.locator('mark')).toContainText('past excerpt');
  await search.fill('ALPHA_MARKER_42');
  await search.press('Enter');
  await expect(sheet).toHaveCount(0);
  await expect(page.getByText('Needle keyword ALPHA_MARKER_42')).toBeInViewport();
  await title.click();
  await expect(search).toHaveValue('');
  await search.fill('#1');
  await expect(sheet.locator('[data-testid^="outline-turn-"]')).toHaveCount(1);
  await search.press('Enter');
  await expect(page.getByText('Refactor auth middleware and verify tests')).toBeInViewport();
});

test('turn outline lists turns with status and jumps to an earlier turn in a virtualized conversation', async ({ page }) => {
  await openChat(page, { longTimelineCount: 120 });
  await page.getByTestId('chat-menu-btn').click();
  await expect(page.getByTestId('menu-action-outline')).toBeVisible();
  await page.getByTestId('menu-action-outline').click();
  const sheet = page.getByTestId('turn-outline-sheet');
  await expect(sheet).toBeVisible();
  await expect(page.getByTestId('outline-turn-1')).toBeVisible();

  await page.getByTestId('outline-turn-1').click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByText('Refactor auth middleware and verify tests')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'turn-outline');
});

test('mermaid fenced block renders sanitized SVG, toggles source, opens fullscreen zoom lightbox, and falls back on syntax error', async ({ page }) => {
  await openChat(page, {
    timeline: [
      {
        kind: 'message',
        id: 'm-mermaid-ok',
        role: 'agent',
        text: 'Architecture:\n\n```mermaid\ngraph LR\n  Phone --> Relay\n  Relay --> Desktop\n```',
        truncated: false,
        turnId: 'turn-m1',
        subagent: null,
      },
      {
        kind: 'message',
        id: 'm-mermaid-bad',
        role: 'agent',
        text: 'Broken diagram:\n\n```mermaid\ngraph LR\n  A --> --> --> [\n```',
        truncated: false,
        turnId: 'turn-m2',
        subagent: null,
      },
    ],
  });

  const blocks = page.getByTestId('mermaid-block');
  await expect(blocks).toHaveCount(2);

  // Valid diagram renders SVG and toggles cleanly to source and back
  const okBlock = blocks.nth(0);
  await expect(okBlock.getByTestId('mermaid-diagram').locator('svg')).toBeVisible({ timeout: 10000 });
  await okBlock.getByTestId('mermaid-mode-toggle').click();
  await expect(okBlock.getByTestId('mermaid-source')).toContainText('Phone --> Relay');
  await okBlock.getByTestId('mermaid-mode-toggle').click();
  await expect(okBlock.getByTestId('mermaid-diagram')).toBeVisible();

  // Zoom lightbox opens, zooms in/resets, and closes cleanly
  await okBlock.getByTestId('mermaid-zoom-btn').click();
  const lightbox = page.getByTestId('mermaid-lightbox');
  await expect(lightbox).toBeVisible();
  await page.getByTestId('mermaid-zoom-in').click();
  await expect(page.getByTestId('mermaid-zoom-reset')).toHaveText('125%');
  await page.getByTestId('mermaid-zoom-reset').click();
  await expect(page.getByTestId('mermaid-zoom-reset')).toHaveText('100%');
  await page.getByTestId('mermaid-lightbox-close').click();
  await expect(lightbox).toHaveCount(0);

  // Invalid mermaid syntax falls back cleanly to source view with notice
  const badBlock = blocks.nth(1);
  await expect(badBlock.getByTestId('mermaid-fallback')).toBeVisible({ timeout: 10000 });
  await expect(badBlock.getByTestId('mermaid-source')).toContainText('A --> --> --> [');
  await assertNoHorizontalOverflow(page, 'mermaid-chat');
});

test('short replies fill the empty box in two taps, after the suggestions of the CLI, and never replace a draft', async ({ page }) => {
  await openChat(page, { snapshot: { suggestions: [{ label: 'Fix the tests', prompt: 'Fix the failing tests' }] } });
  const input = page.getByTestId('chat-composer-input');
  const row = page.getByTestId('composer-suggestions');
  await expect(row.getByRole('button')).toHaveText(['Fix the tests', '继续', '运行测试', '解释一下改动']);
  await page.getByTestId('quick-reply-0').click();
  await expect(input).toHaveValue('继续');
  await expect(input).toBeFocused();
  await expect(row).toHaveCount(0);
  expect(await calls(page, 'acp_send_prompt')).toHaveLength(0);
  await page.getByTestId('composer-send-btn').click();
  await expect.poll(async () => (await calls(page, 'acp_send_prompt')).map((call: any) => call.params.text)).toEqual(['继续']);
  await assertNoHorizontalOverflow(page, 'quick-replies');
});

test('short replies are absent while a turn runs', async ({ page }) => {
  await openChat(page, { sessionState: 'running' });
  await expect(page.getByTestId('composer-stop-btn')).toBeVisible();
  await expect(page.getByTestId('composer-suggestions')).toHaveCount(0);
});

const own = (id: string, text: string) => ({ kind: 'message', id, role: 'user', text, truncated: false, turnId: id, subagent: null });

/** The caret is placed a frame after a text was filled in, which would undo the selection that `fill` makes first. */
const caretPlaced = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));

test('recently sent messages go behind the draft, reach further back on request, and ArrowUp brings the last one', async ({ page }) => {
  await openChat(page, { historyPage: 6, timeline: Array.from({ length: 26 }, (_, i) => own(`own-${i}`, `Message ${i}`)) });
  const input = page.getByTestId('chat-composer-input');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('Message 25');
  await caretPlaced(page);
  await input.fill('My draft');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('My draft');

  await page.getByTestId('composer-add-btn').click();
  await page.getByTestId('composer-recent-btn').click();
  const rows = page.locator('[data-testid^="recent-message-"]');
  await expect(rows).toHaveCount(6);
  await expect(rows.first()).toHaveText('Message 25');
  await page.getByTestId('recent-load-earlier').click();
  await expect(rows).toHaveCount(12);
  await page.getByTestId('recent-load-earlier').click();
  await expect(rows).toHaveCount(18);
  await page.getByTestId('recent-load-earlier').click();
  // Twenty at most, and then there is nothing more to load.
  await expect(rows).toHaveCount(20);
  await expect(page.getByTestId('recent-load-earlier')).toHaveCount(0);
  await rows.nth(1).click();
  await expect(input).toHaveValue('My draft\nMessage 24');
  await caretPlaced(page);

  // The list of commands keeps its own arrows.
  await input.fill('/');
  await expect(page.getByTestId('slash-menu')).toBeVisible();
  await input.press('ArrowUp');
  await expect(input).toHaveValue('/');
  await expect(page.locator('[data-testid^="slash-cmd-"][aria-selected="true"]')).toHaveCount(1);
});

const agent = (id: string, text: string) => ({ kind: 'message', id, role: 'agent', text, truncated: false, turnId: 'turn-s', subagent: null });

/** Selects from the first appearance of `from` to the end of `to` inside of an element, as a finger or mouse would. */
const select = (page: Page, testId: string, from: string, to: string) => page.getByTestId(testId).evaluate((root, [first, last]) => {
  const texts: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) texts.push(walker.currentNode as Text);
  const start = texts.find((node) => node.data.includes(first))!;
  const end = texts.findLast((node) => node.data.includes(last))!;
  window.getSelection()!.setBaseAndExtent(start, start.data.indexOf(first), end, end.data.indexOf(last) + last.length);
}, [from, to]);
const selected = (page: Page) => page.evaluate(() => window.getSelection()!.toString());

test('selected lines of a reply are quoted alone, code keeps its indentation, and own messages offer nothing', async ({ page }) => {
  await openChat(page, { timeline: [
    own('ask', 'Only my own words'),
    agent('two', 'First line\nSecond line\nThird line\n\nNext paragraph'),
    agent('code', '```\nfn main() {\n    if ready {\n        run();\n    }\n}\n```'),
  ] });
  const input = page.getByTestId('chat-composer-input');
  const bar = page.getByTestId('selection-bar');
  await input.fill('Look:');
  await select(page, 'msg-agent-two', 'Second', 'Third line');
  await expect(bar).toBeVisible();
  // Below the conversation, so it covers neither the text nor the menu of the system.
  const barBox = (await bar.boundingBox())!;
  const view = (await page.getByTestId('chat-scroll-container').boundingBox())!;
  expect(barBox.y).toBeGreaterThanOrEqual(view.y + view.height - 1);
  await page.getByTestId('selection-quote').click();
  await expect(input).toHaveValue('Look:\n\n> Second line\n> Third line\n');
  await expect(bar).toHaveCount(0);

  await input.fill('');
  await select(page, 'msg-agent-two', 'Third', 'Next paragraph');
  await page.getByTestId('selection-quote').click();
  await expect(input).toHaveValue('> Third line\n> \n> Next paragraph\n');

  await input.fill('');
  await select(page, 'msg-agent-code', '    if ready', 'run();');
  await page.getByTestId('selection-quote').click();
  await expect(input).toHaveValue('>     if ready {\n>         run();\n');

  await select(page, 'msg-user-ask', 'Only', 'words');
  await expect.poll(() => selected(page)).toBe('Only my own words');
  await expect(bar).toHaveCount(0);
});

test('a touch that ends the selection before the tap still quotes it', async ({ page }) => {
  await openChat(page, { timeline: [agent('two', 'First line\nSecond line')] });
  await select(page, 'msg-agent-two', 'Second', 'line');
  const quote = page.getByTestId('selection-quote');
  await quote.dispatchEvent('pointerdown');
  await page.evaluate(() => window.getSelection()!.removeAllRanges());
  await quote.click();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('> Second line\n');
});

test('the output of a step can be quoted from its sheet, and the sheet keeps its content meanwhile', async ({ page }) => {
  const tool = (output: string) => ({
    kind: 'tool', id: 'tool-out', callId: 'call-out', title: 'Run the tests', toolKind: 'execute', status: 'in_progress',
    content: [], locations: [], rawInput: null, output: { text: output, error: false, truncated: false },
    capabilities: [], turnId: 'turn-s', subagent: null, permission: null,
  });
  await openChat(page, { sessionState: 'running', timeline: [own('ask', 'Test it'), tool('ok 1\n  ok 2\nok 3')] });
  await page.locator('[data-testid^="process-toggle-"]').last().click();
  await page.getByTestId('process-step-tool-out').click();
  const sheet = page.getByTestId('step-detail-sheet');
  await expect(sheet).toContainText('ok 3');
  await select(page, 'step-detail-sheet', '  ok 2', 'ok 3');
  await expect(sheet.getByTestId('selection-bar')).toBeVisible();
  await emit(page, 40, { kind: 'item', item: tool('ok 1\n  ok 2\nok 3\nok 4') });
  // Long enough for the update to be drawn: nothing may change here.
  await page.waitForTimeout(200);
  await expect(sheet).not.toContainText('ok 4');
  await page.getByTestId('selection-quote').click();
  await expect(sheet).toContainText('ok 4');
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('>   ok 2\n> ok 3\n');
});

test('a selection survives a reply that goes on and scrolling far away, and the rest arrives when it ends', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: (text: string) => { (window as any).copied = text; return Promise.resolve(); },
    } });
  });
  await openChat(page, { sessionState: 'running', longTimelineCount: 120, timeline: [agent('live', 'The first words of the reply')] });
  const row = page.getByTestId('msg-agent-live');
  await expect(row).toBeVisible();
  await select(page, 'msg-agent-live', 'first', 'words');
  await expect(page.getByTestId('selection-bar')).toBeVisible();
  const before = await scrollTop(page);
  for (let i = 1; i <= 5; i += 1) {
    await emit(page, 200 + i, { kind: 'item', item: agent('live', `The first words of the reply${'\n\nMore text.'.repeat(i * 4)}`) });
  }
  await emit(page, 210, { kind: 'item', item: agent('after', 'Another reply below') });
  await expect(page.getByTestId('msg-agent-after')).toHaveCount(1);
  expect(await selected(page)).toBe('first words');
  await expect(row).not.toContainText('More text.');
  expect(Math.abs(await scrollTop(page) - before)).toBeLessThanOrEqual(1);

  await page.getByTestId('chat-scroll-container').evaluate((el) => { el.scrollTop = 0; });
  await expect(page.getByTestId('msg-user-m-user-1')).toBeVisible();
  await expect(row).toHaveCount(1);
  expect(await selected(page)).toBe('first words');
  await page.getByTestId('selection-copy').click();
  await expect(page.getByTestId('selection-bar')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).copied)).toBe('first words');
  await page.getByTestId('chat-jump-bottom-btn').click();
  await expect(row).toContainText('More text.');
});

for (const state of ['read-only', 'offline'] as const) {
  test(`selected text can only be copied while the phone is ${state}`, async ({ page }) => {
    await openChat(page, { timeline: [agent('two', 'First line\nSecond line')], permission: state === 'read-only' ? 'readonly' : 'control' });
    if (state === 'offline') {
      await page.evaluate(() => (window as any).__MOBILE_TEST__.emitEvent({ kind: 'connection_status_changed', payload: {
        hostId: 'host-studio', hostName: 'Studio-Linux', state: 'host_offline', activeTransport: null, activeEndpoint: null,
        permission: 'control', allowPersistentRules: false, sessionBindingId: null, reason: 'desktop_sleeping',
        attemptCount: 0, lastConnectedAt: 1, routeAttempts: [],
      } }));
      await expect(page.getByTestId('chat-offline-strip')).toBeVisible();
    }
    await select(page, 'msg-agent-two', 'First', 'Second line');
    await expect(page.getByTestId('selection-copy')).toBeVisible();
    await expect(page.getByTestId('selection-quote')).toHaveCount(0);
  });
}
