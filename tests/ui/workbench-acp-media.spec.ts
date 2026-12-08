import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/**
 * The pictures a conversation shows (R25): the person's own, when the host hands them
 * over by media id, and the ones a tool returned. Nothing here reads a file from this
 * machine or invents image data: the host is a map of ids to base64 payloads, so the
 * assertions are about what Cliora draws and what it says when it cannot.
 */

const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const send = (page: Page, event: Record<string, unknown>) => page.evaluate((value) => (window as any).__acpEvent(value), event);
const hostState = (page: Page, id: string, patch: Record<string, unknown>) => page.evaluate(([sessionId, value]) => (window as any).__acpSessionState(sessionId, value), [id, patch] as const);

/** 4×4 pictures, one per format the protocol may carry; each decodes to 4×4. */
const PIXELS = {
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAE0lEQVR4nGM8ISfHAANMcBZeDgA0dgEMydTl/QAAAABJRU5ErkJggg==',
  jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDkKKKK8U/TD//Z',
  gif: 'R0lGODdhBAAEAIEAAMgeHgAAAAAAAAAAACwAAAAABAAEAAAICQABCBxIsCCAgAA7',
  webp: 'UklGRjoAAABXRUJQVlA4IC4AAACwAQCdASoEAAQAAUAmJaACdLoABDAAAP7x3I/4DdfFtMv/vYL/3YL/3YL/WwAA',
};

/** A media record as the host publishes it: identity and fate, never the bytes. */
function record(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, kind: 'image', mimeType: 'image/png', size: 104, messageId: null, toolCallId: null,
    source: 'user', available: true, reason: null, ...overrides,
  };
}

/** One message of the person's with image attachments, named as the host names them. */
function userTurn(id: string, text: string, names: string[]) {
  return {
    kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId: 'turn-1', subagent: null,
    attachments: names.map((name) => ({ type: 'image' as const, name, delivery: null })),
  };
}

/** Completed lightweight steps fold into a work-process section and then a group:
 *  open both before reading a step. */
/** Completed lightweight steps fold into a work-process section and then a group:
 *  open both, waiting for the timeline to draw them first. */
const openToolGroup = async (panel: ReturnType<typeof panelOf>) => {
  const process = panel.locator('[data-acp-process] [class*="processHead"] > button[aria-expanded="false"]');
  const group = panel.locator('[data-acp-tool-group] > button[aria-expanded="false"]');
  await expect(panel.locator('[data-acp-process], [data-acp-tool-group]').first()).toBeVisible();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const toggle = await process.count() ? process : group;
    if (!(await toggle.count())) return;
    await toggle.first().click();
  }
};

const noOverflow = async (page: Page) => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
};

test('the host’s pictures show as real thumbnails in every format, read by record id once each', async ({ page }) => {
  await page.addInitScript(() => {
    const revoked: string[] = [];
    Object.assign(window, { __revoked: revoked });
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string) => { revoked.push(url); revoke(url); };
  });
  const names = ['shot.png', 'photo.jpg', 'loop.gif', 'still.webp'];
  const formats = [
    record('m-png', { mimeType: 'image/png' }),
    record('m-jpeg', { mimeType: 'image/jpeg' }),
    record('m-gif', { mimeType: 'image/gif' }),
    record('m-webp', { mimeType: 'image/webp' }),
  ];
  await installAcpMock(page, {
    interaction: 'acp',
    mediaData: { 'm-png': PIXELS.png, 'm-jpeg': PIXELS.jpeg, 'm-gif': PIXELS.gif, 'm-webp': PIXELS.webp },
    conversations: [snapshot({ id: 'a1', timeline: [
      userTurn('turn-1-user', '看这四张图', names),
      toolItem('t1', { title: '读取截图', toolKind: 'read', status: 'completed' }),
    ] as any, media: formats.map((entry, index) => ({ ...entry, messageId: 'turn-1-user', toolCallId: null })) })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const bubble = panel.locator('[data-item-id="turn-1-user"]');
  const thumbs = bubble.locator('[data-acp-image-thumb]');
  await expect(thumbs).toHaveCount(4);
  // Each thumbnail is the picture itself: a Blob URL that decodes at its own size.
  const loaded = await thumbs.locator('img').evaluateAll((nodes) => nodes.map((node) => {
    const image = node as HTMLImageElement;
    return { src: image.src, width: image.naturalWidth, height: image.naturalHeight, alt: image.alt };
  }));
  expect(loaded.map((image) => image.src.startsWith('blob:'))).toEqual([true, true, true, true]);
  expect(loaded.map((image) => `${image.width}x${image.height}`)).toEqual(['4x4', '4x4', '4x4', '4x4']);
  expect(loaded.map((image) => image.alt)).toEqual(names);
  // A name is a name: no media type and no empty frame is shown instead of the picture.
  await expect(bubble).not.toContainText('image/png');
  await expect(bubble.locator('[data-acp-image-placeholder]')).toHaveCount(0);
  // One read per record, by id, and never a read of a file on this machine.
  expect((await testState(page)).mediaReads).toEqual([['a1', 'm-png'], ['a1', 'm-jpeg'], ['a1', 'm-gif'], ['a1', 'm-webp']]);
  expect((await testState(page)).imageReads).toEqual([]);

  // The thumbnail opens the original; Escape closes it and the thumbnail keeps focus.
  await thumbs.nth(1).click();
  const preview = page.getByRole('dialog', { name: 'photo.jpg' });
  await expect(preview.locator('[data-acp-image-preview] img')).toHaveAttribute('src', loaded[1].src);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await expect(thumbs.nth(1)).toBeFocused();

  // Reading the same records again (a snapshot or a switch back) asks the host nothing.
  await hostState(page, 'a1', { seq: 2 });
  await expect(thumbs).toHaveCount(4);
  expect((await testState(page)).mediaReads).toHaveLength(4);
  expect(await page.evaluate(() => (window as any).__revoked)).toEqual([]);
});

test('a record the host cannot hand over says why, and one it never mentions is explained without a read', async ({ page }) => {
  const reasons = [
    record('m-oversize', { available: false, reason: 'oversize' }),
    record('m-unsupported', { available: false, reason: 'unsupported' }),
    record('m-undecodable', { available: false, reason: 'undecodable' }),
    record('m-empty', { available: false, reason: 'empty' }),
    record('m-silent', { available: false, reason: null }),
  ];
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', timeline: [userTurn('turn-1-user', '这些图呢', ['big.png', 'odd.svg', 'bad.png', 'empty.png', 'quiet.png'])] as any,
      media: reasons.map((entry) => ({ ...entry, messageId: 'turn-1-user' })) })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const cells = panel.locator('[data-item-id="turn-1-user"] [data-acp-image-placeholder]');
  await expect(cells).toHaveCount(5);
  await expect(cells.nth(0)).toContainText('原图超过大小上限');
  await expect(cells.nth(1)).toContainText('不支持的图片格式');
  await expect(cells.nth(2)).toContainText('图片数据无法解码');
  await expect(cells.nth(3)).toContainText('图片内容为空');
  // A host that only says "not available" still gives the reader a reason.
  await expect(cells.nth(4)).toContainText('原图未随历史提供');
  // Every cell is named for assistive tech, with the picture's own name and the reason.
  await expect(cells.nth(0)).toHaveAttribute('aria-label', /big\.png：原图超过大小上限/);
  // Nothing was read: the host already said there are no bytes.
  expect((await testState(page)).mediaReads).toEqual([]);
});

test('a picture the host publishes after its message appears in place, and a failed read is worded', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    mediaData: { 'm-later': PIXELS.png },
    conversations: [snapshot({ id: 'a1', timeline: [userTurn('turn-1-user', '恢复的截图', ['later.png', 'gone.png'])] as any })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const bubble = panel.locator('[data-item-id="turn-1-user"]');
  const cells = bubble.locator('[data-acp-image-placeholder]');
  // Nothing is bound yet: the original was not part of what arrived, and that is said.
  await expect(cells).toHaveCount(2);
  await expect(cells.first()).toHaveAttribute('data-acp-image-reason', 'missing');
  await expect(cells.first()).toContainText('原图未随历史提供');

  // The host then publishes the records for this very message: the first picture appears
  // in place without a reload and is read once; the second has no bytes, so the read
  // failure is worded instead of leaving the earlier guess on screen.
  const later = record('m-later', { messageId: 'turn-1-user' });
  await send(page, { sessionId: 'a1', seq: 2, kind: 'media', records: [later] });
  await send(page, { sessionId: 'a1', seq: 3, kind: 'media', records: [later, record('m-gone', { messageId: 'turn-1-user' })] });
  const thumb = bubble.locator('[data-acp-image-thumb]');
  await expect(thumb).toHaveCount(1);
  await expect(thumb.locator('img')).toHaveAttribute('alt', 'later.png');
  await expect.poll(() => thumb.locator('img').evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(4);
  const failed = bubble.locator('[data-acp-image-placeholder]');
  await expect(failed).toHaveCount(1);
  await expect(failed).toHaveAttribute('data-acp-image-reason', 'load');
  await expect(failed).toContainText('读取原图失败');
  expect((await testState(page)).mediaReads).toEqual([['a1', 'm-later'], ['a1', 'm-gone']]);
});

test('a tool’s returned pictures draw in one grid, and a missing or broken one is diagnostic', async ({ page }) => {
  const images = [
    toolItem('t1', { title: '截图', toolKind: 'other', status: 'completed', content: [
      { type: 'image', mimeType: 'image/png', mediaId: 'm-one' },
      { type: 'image', mimeType: 'image/gif', mediaId: 'm-two' },
    ] }),
    toolItem('t2', { title: '旧截图', toolKind: 'other', status: 'completed', content: [{ type: 'image', mimeType: 'image/png', mediaId: null }] }),
    toolItem('t3', { title: '坏图', toolKind: 'other', status: 'completed', content: [{ type: 'image', mimeType: 'image/png', mediaId: 'm-broken' }] }),
  ];
  await installAcpMock(page, {
    interaction: 'acp',
    mediaData: { 'm-one': PIXELS.png, 'm-two': PIXELS.gif, 'm-broken': 'bm90IGFuIGltYWdl' },
    conversations: [snapshot({ id: 'a1', timeline: images as any, media: [
      record('m-one', { toolCallId: 't1', source: 'tool' }),
      record('m-two', { toolCallId: 't1', source: 'tool', mimeType: 'image/gif' }),
      record('m-broken', { toolCallId: 't3', source: 'tool' }),
    ] })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  await openToolGroup(panel);

  await panel.locator('[data-item-id="tool:t1"]').getByRole('button', { name: /截图/ }).click();
  const grid = panel.locator('[data-item-id="tool:t1"] [data-acp-tool-images]');
  await expect(grid).toHaveCount(1);
  const thumbs = grid.locator('[data-acp-image-thumb]');
  await expect(thumbs).toHaveCount(2);
  await expect.poll(() => thumbs.locator('img').evaluateAll((nodes) =>
    nodes.map((node) => (node as HTMLImageElement).naturalWidth))).toEqual([4, 4]);

  // A content that named no record says the original did not travel with the history.
  await panel.locator('[data-item-id="tool:t2"]').getByRole('button', { name: /旧截图/ }).click();
  await expect(panel.locator('[data-item-id="tool:t2"] [data-acp-image-placeholder]')).toContainText('原图未随历史提供');

  // Bytes that are not a picture become a stated placeholder, not a blank frame.
  await panel.locator('[data-item-id="tool:t3"]').getByRole('button', { name: /坏图/ }).click();
  const broken = panel.locator('[data-item-id="tool:t3"] [data-acp-image-placeholder]');
  await expect(broken).toHaveAttribute('data-acp-image-reason', 'undecodable');
  await expect(broken).toContainText('图片数据无法解码');
  // A tool picture is read from the host by id: no local path was opened for it.
  expect((await testState(page)).imageReads).toEqual([]);
});

test('sessions keep their own pictures: switching never revokes one, closing releases exactly one session’s', async ({ page }) => {
  await page.addInitScript(() => {
    const revoked: string[] = [];
    Object.assign(window, { __revoked: revoked });
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string) => { revoked.push(url); revoke(url); };
  });
  await installAcpMock(page, {
    interaction: 'acp',
    mediaData: { 'm-a': PIXELS.png, 'm-b': PIXELS.gif },
    conversations: [
      snapshot({ id: 'a1', timeline: [userTurn('a1-user', '第一个会话的图', ['one.png'])] as any, media: [record('m-a', { messageId: 'a1-user' })] }),
      snapshot({ id: 'a2', seq: 1, timeline: [userTurn('a2-user', '第二个会话的图', ['two.gif'])] as any, media: [record('m-b', { messageId: 'a2-user', mimeType: 'image/gif' })] }),
    ],
  });
  await openWorkbench(page);
  const first = panelOf(page);
  await expect(first.locator('[data-item-id="a1-user"] [data-acp-image-thumb]')).toHaveCount(1);
  const firstUrl = await first.locator('[data-item-id="a1-user"] img').getAttribute('src');

  // Switching away and back shows the same picture from the same URL.
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  const second = panelOf(page, 'a2');
  await expect(second.locator('[data-item-id="a2-user"] [data-acp-image-thumb]')).toHaveCount(1);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(first.locator('[data-item-id="a1-user"] img')).toHaveAttribute('src', firstUrl!);
  expect(await page.evaluate(() => (window as any).__revoked)).toEqual([]);
  expect((await testState(page)).mediaReads).toEqual([['a1', 'm-a'], ['a2', 'm-b']]);

  // Closing the first conversation gives back its URL only.
  await hostState(page, 'a1', { state: 'closed', seq: 3 });
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  await page.getByRole('menu').locator('[data-acp-menu-close]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__revoked)).toEqual([firstUrl]);
});

/** Pictures the agent sent back with a reply (R12/R25): bound to that reply by the
 *  message id the host recorded, shown as the real thumbnail or as a stated reason,
 *  never as an empty frame — and the conversation's audio is never played by itself. */
test('a picture the agent sends back draws under its own reply, and says why when it cannot', async ({ page }) => {
  await page.addInitScript(() => {
    const revoked: string[] = [];
    Object.assign(window, { __revoked: revoked });
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string) => { revoked.push(url); revoke(url); };
  });
  const initialMedia = [
    record('m-reply', { messageId: 'reply-1', source: 'inbound' }),
    record('m-gone', { messageId: 'reply-2', source: 'inbound', available: false, reason: 'not-reported' }),
  ];
  await installAcpMock(page, {
    interaction: 'acp',
    mediaData: { 'm-reply': PIXELS.png, 'm-late': PIXELS.gif },
    conversations: [snapshot({ id: 'a1', timeline: [
      userTurn('turn-1-user', '看一下', []),
      agentMessage('reply-1', '图在这里。'),
      agentMessage('reply-2', '这张只留下记录。'),
      agentMessage('reply-3', '这张稍后才到。'),
    ] as any, media: initialMedia })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);

  // The reply that arrived with a picture shows the picture itself, at its own size.
  const first = panel.locator('[data-item-id="reply-1"] [data-acp-image-thumb]');
  await expect(first).toHaveCount(1);
  await expect.poll(() => first.locator('img').evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(4);
  // It is bound to that message alone: no other reply draws it.
  await expect(panel.locator('[data-item-id="reply-2"] [data-acp-image-thumb]')).toHaveCount(0);
  await expect(panel.locator('[data-item-id="reply-3"] [data-acp-inbound-media]')).toHaveCount(0);

  // A record the host could not keep is a stated reason, not a blank box.
  const missing = panel.locator('[data-item-id="reply-2"] [data-acp-image-placeholder]');
  await expect(missing).toHaveCount(1);
  await expect(missing).toHaveAttribute('data-acp-image-reason', 'not-reported');
  await expect(missing).toContainText('原图未随历史提供');
  // Every inbound cell is one or the other: a picture, or the reason it is not there.
  const cells = await panel.locator('[data-acp-inbound-media] li').evaluateAll((nodes) => nodes.map((node) => ({
    thumb: !!node.querySelector('[data-acp-image-thumb]'),
    placeholder: !!node.querySelector('[data-acp-image-placeholder]'),
  })));
  expect(cells).toHaveLength(2);
  expect(cells.every((cell) => cell.thumb !== cell.placeholder)).toBe(true);
  // The reply's own text stays whole (R24), and nothing here starts playing by itself.
  await expect(panel.locator('[data-item-id="reply-1"]')).toContainText('图在这里。');
  await expect(panel.locator('audio')).toHaveCount(0);
  expect(await page.evaluate(() => document.querySelectorAll('audio[autoplay], [autoplay]').length)).toBe(0);
  expect((await testState(page)).mediaReads).toEqual([['a1', 'm-reply']]);

  // A picture the host publishes after its reply is already on screen appears in place:
  // the reply is handed the new record and nothing is read for the pictures that have none.
  const lateRecord = record('m-late', { messageId: 'reply-3', source: 'inbound', mimeType: 'image/gif' });
  await send(page, { sessionId: 'a1', seq: 2, kind: 'media', records: [...initialMedia, lateRecord] });
  const late = panel.locator('[data-item-id="reply-3"] [data-acp-image-thumb]');
  await expect(late).toHaveCount(1);
  await expect.poll(() => late.locator('img').evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(4);
  await expect(late.locator('img')).toHaveAttribute('alt', '图片');
  expect((await testState(page)).mediaReads).toEqual([['a1', 'm-reply'], ['a1', 'm-late']]);

  // A snapshot or an increment asks the host nothing and revokes nothing (R25).
  await hostState(page, 'a1', { seq: 3, media: [...initialMedia, lateRecord] });
  await expect(first).toHaveCount(1);
  await expect(late).toHaveCount(1);
  expect((await testState(page)).mediaReads).toHaveLength(2);
  expect(await page.evaluate(() => (window as any).__revoked)).toEqual([]);

  const oldUrl = await first.locator('img').getAttribute('src');
  await send(page, { sessionId: 'a1', seq: 4, kind: 'media', records: [initialMedia[1], lateRecord] });
  await expect(first).toHaveCount(0);
  await expect(late).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => (window as any).__revoked)).toEqual([oldUrl]);
});

/** Pictures fit the narrowest supported window in one theme (R22/R25). */
function narrowWindow(theme: 'light' | 'dark') {
  test(`pictures fit a 720px window in the ${theme} theme with no horizontal overflow`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 900 });
    await installAcpMock(page, {
      interaction: 'acp', theme,
      mediaData: { m1: PIXELS.png, m2: PIXELS.png, m3: PIXELS.png, m4: PIXELS.png },
      conversations: [snapshot({ id: 'a1', timeline: [
        userTurn('turn-1-user', '四张很长的文件名的截图', ['a-very-long-file-name-for-a-screenshot.png', 'b.png']),
        toolItem('t1', { title: '工具截图', toolKind: 'other', status: 'completed', content: [
          { type: 'image', mimeType: 'image/png', mediaId: 'm3' },
          { type: 'image', mimeType: 'image/png', mediaId: 'm4' },
        ] }),
      ] as any, media: [
        record('m1', { messageId: 'turn-1-user' }),
        record('m2', { messageId: 'turn-1-user' }),
        record('m3', { toolCallId: 't1', source: 'tool' }),
        record('m4', { toolCallId: 't1', source: 'tool' }),
      ] })],
    });
    await openWorkbench(page);
    const panel = panelOf(page);
    await expect(panel.locator('[data-item-id="turn-1-user"] [data-acp-image-thumb]')).toHaveCount(2);
    await openToolGroup(panel);
    await panel.locator('[data-item-id="tool:t1"]').getByRole('button', { name: /工具截图/ }).click();
    await expect(panel.locator('[data-item-id="tool:t1"] [data-acp-image-thumb]')).toHaveCount(2);
    await noOverflow(page);
  });
}

narrowWindow('light');
narrowWindow('dark');

test('replayed user message without attachments falls back to bound media records for thumbnails (R9)', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    mediaData: { 'm-replayed': PIXELS.png },
    conversations: [snapshot({
      id: 'a1',
      resume: 'loaded',
      timeline: [
        { kind: 'message', id: 'msg-server-99', role: 'user', text: '重放后的截图消息', truncated: false, turnId: 'turn-1', subagent: null },
      ] as any,
      media: [record('m-replayed', { messageId: 'msg-server-99', source: 'user' })],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const thumb = panel.locator('[data-item-id="msg-server-99"] [data-acp-image-thumb]');
  await expect(thumb).toHaveCount(1);
  await expect.poll(() => thumb.locator('img').evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(4);
});
