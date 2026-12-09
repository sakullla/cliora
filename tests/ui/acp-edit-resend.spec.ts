import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot } from './acpMock';

/**
 * R4 / ADR-4: in a conversation that can fork, a prompt the agent named itself
 * (`protocolBound`) is edited in place and resent on a fork at it; the latest normally
 * ended turn can be generated again the same way. Without fork the bubble keeps the
 * summary continuation. Synthetic IPC only: the host sending the prompt once the fork
 * is resumed is covered by the Rust session tests.
 */

const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const panelOf = (page: Page, id: string) => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const inputOf = (panel: ReturnType<typeof panelOf>) => panel.locator('[data-acp-composer] textarea');

function userMessage(id: string, text: string, turnId: string, extra: Record<string, unknown> = {}) {
  return { kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId, subagent: null, ...extra };
}

function turnEnd(id: string, turnId: string, reason = 'end_turn') {
  return { kind: 'turn' as const, id, turnId, reason };
}

const agentWith = (fork: boolean) => ({
  ...snapshot({ id: 'x' }).agent,
  sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork },
});

function conversation(id: string, fork: boolean, options: { bound?: boolean; lastReason?: string } = {}) {
  const bound = options.bound ?? true;
  const mark = bound ? { protocolBound: true } : {};
  return snapshot({
    id,
    nativeSessionId: `native-${id}`,
    directory: 'C:/work/app',
    agent: agentWith(fork),
    timeline: [
      userMessage('u1', '第一轮：初始化路由', 'turn-1', mark),
      agentMessage('m1', '已完成路由初始化。', { turnId: 'turn-1' }),
      turnEnd('t1-end', 'turn-1'),
      userMessage('u2', '第二轮：加上灰度开关', 'turn-2', mark),
      agentMessage('m2', '已加上灰度开关。', { turnId: 'turn-2' }),
      turnEnd('t2-end', 'turn-2', options.lastReason ?? 'end_turn'),
    ] as never,
  });
}

async function openEditor(panel: ReturnType<typeof panelOf>, messageId: string) {
  const message = panel.locator(`[data-item-id="${messageId}"]`);
  await message.hover();
  await message.locator('[data-acp-edit-resend]').click();
  const editor = panel.locator(`[data-item-id="${messageId}"] [data-acp-edit-input]`);
  await expect(editor).toBeVisible();
  return editor;
}

test('edit and resend replaces branch on a confirmed prompt: Esc cancels, Enter forks and sends the edited text', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', conversations: [conversation('c-fork', true)] });
  await openWorkbench(page);
  const panel = panelOf(page, 'c-fork');
  await expect(panel).toBeVisible();

  // The entry takes the branch slot: one action, renamed.
  const u2 = panel.locator('[data-item-id="u2"]');
  await u2.hover();
  await expect(u2.locator('[data-acp-edit-resend]')).toHaveAttribute('aria-label', '编辑重发');
  await expect(u2.locator('[data-acp-branch]')).toHaveCount(0);

  // Esc leaves the message as it was and forks nothing.
  let editor = await openEditor(panel, 'u2');
  await expect(editor).toHaveValue('第二轮：加上灰度开关');
  await expect(editor).toBeFocused();
  await editor.press('Escape');
  await expect(panel.locator('[data-acp-edit-input]')).toHaveCount(0);
  await expect(u2).toContainText('第二轮：加上灰度开关');
  expect((await testState(page)).forks).toEqual([]);

  // Shift+Enter breaks the line; Enter forks at the message and sends the edit.
  editor = await openEditor(panel, 'u2');
  await editor.fill('第二轮：改成按用户比例灰度');
  await editor.press('Shift+Enter');
  await editor.pressSequentially('并保留开关');
  await editor.press('Enter');
  await expect.poll(async () => (await testState(page)).forks).toEqual([['c-fork', 'native-c-fork', 'u2']]);
  const state = await testState(page);
  expect(state.forkPrompts).toEqual([{ text: '第二轮：改成按用户比例灰度\n并保留开关', attachments: [] }]);
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // The new branch opens with the edited prompt after the earlier history.
  const forked = panelOf(page, 'fork-2');
  await expect(forked).toBeVisible();
  await expect(forked.locator('[data-item-id="u1"]')).toContainText('第一轮：初始化路由');
  await expect(forked.locator('[data-item-id="u2"]')).toHaveCount(0);
  await expect(forked.locator('[data-role="user"]').last()).toContainText('第二轮：改成按用户比例灰度');
  await expect(inputOf(forked)).toHaveValue('');

  // The source conversation is unchanged.
  await page.locator('[role="tab"][data-session-id="c-fork"]').click();
  await expect(panel.locator('[data-acp-edit-input]')).toHaveCount(0);
  await expect(panel.locator('[data-item-id="u2"]')).toContainText('第二轮：加上灰度开关');
  await expect(panel.locator('[data-item-id="m2"]')).toContainText('已加上灰度开关。');
  await expect(inputOf(panel)).toHaveValue('');
});

test('a failed fork keeps the edit with its reason; a fork whose conversation did not start returns the edit to the input', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', conversations: [conversation('c-fork', true)], failFork: '远端分叉服务不可用' });
  await openWorkbench(page);
  const panel = panelOf(page, 'c-fork');
  await expect(panel).toBeVisible();

  let editor = await openEditor(panel, 'u2');
  await editor.fill('改过但分叉失败的内容');
  await editor.press('Enter');
  const error = panel.locator('[data-item-id="u2"] [data-acp-edit-error]');
  await expect(error).toContainText('远端分叉服务不可用');
  await expect(editor).toHaveValue('改过但分叉失败的内容');
  await expect(page.locator('[role="tab"][data-session-id="c-fork"]')).toHaveAttribute('aria-selected', 'true');

  // The agent forked but the new conversation could not start.
  await page.evaluate(() => {
    (window as any).__acpTest.failFork = null;
    (window as any).__acpTest.failForkStart = '新会话启动失败';
  });
  await editor.press('Enter');
  await expect(panel.locator('[data-acp-edit-input]')).toHaveCount(0);
  await expect(inputOf(panel)).toHaveValue('改过但分叉失败的内容');
  await expect(panel.getByRole('alert').filter({ hasText: '新会话启动失败' }).first()).toBeVisible();
  await expect(panel.locator('[data-item-id="u2"]')).toContainText('第二轮：加上灰度开关');

  // Esc after a failure still cancels.
  await page.evaluate(() => { (window as any).__acpTest.failForkStart = null; });
  editor = await openEditor(panel, 'u2');
  await editor.press('Escape');
  await expect(panel.locator('[data-acp-edit-input]')).toHaveCount(0);
});

test('without fork, or on a prompt the agent never named, the bubble keeps the summary continuation', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [conversation('c-plain', false), conversation('c-local', true, { bound: false })],
  });
  await openWorkbench(page);

  for (const id of ['c-plain', 'c-local']) {
    await page.locator(`[role="tab"][data-session-id="${id}"]`).click();
    const panel = panelOf(page, id);
    await expect(panel).toBeVisible();
    const u2 = panel.locator('[data-item-id="u2"]');
    await u2.hover();
    await expect(u2.locator('[data-acp-branch]')).toBeVisible();
    await expect(u2.locator('[data-acp-edit-resend]')).toHaveCount(0);
    await expect(u2.locator('[data-acp-branch]')).toHaveAttribute('title', /附前置摘要创建新对话/);
    // Nothing to generate again without a fork point.
    await expect(panel.locator('[data-acp-regenerate]')).toHaveCount(0);
  }

  // The fork-capable conversation with a host-made id never forks at it.
  const local = panelOf(page, 'c-local');
  await local.locator('[data-item-id="u2"]').hover();
  await local.locator('[data-item-id="u2"] [data-acp-branch]').click();
  await expect.poll(async () => (await testState(page)).launches.length).toBe(1);
  expect((await testState(page)).forks).toEqual([]);
  expect((await testState(page)).prompts).toEqual([]);
});

test('regenerate shows on hover of the latest normally ended turn only and forks at its prompt', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [conversation('c-ok', true), conversation('c-failed', true, { lastReason: 'failed' })],
  });
  await openWorkbench(page);

  // A failed last turn keeps the retry and offers no regenerate.
  await page.locator('[role="tab"][data-session-id="c-failed"]').click();
  const failed = panelOf(page, 'c-failed');
  await expect(failed.locator('[data-acp-retry="send"]')).toBeVisible();
  await expect(failed.locator('[data-acp-regenerate]')).toHaveCount(0);

  await page.locator('[role="tab"][data-session-id="c-ok"]').click();
  const panel = panelOf(page, 'c-ok');
  await expect(panel).toBeVisible();
  const regenerate = panel.locator('[data-acp-regenerate]');
  await expect(regenerate).toHaveCount(1);
  await expect(panel.locator('[data-item-id="t2-end"] [data-acp-regenerate]')).toHaveCount(1);
  // Not part of the default view: it shows only on hover.
  await expect(regenerate).toHaveCSS('opacity', '0');
  await panel.locator('[data-item-id="m2"]').hover();
  await expect(regenerate).toHaveCSS('opacity', '1');
  await regenerate.click();
  await expect.poll(async () => (await testState(page)).forks).toEqual([['c-ok', 'native-c-ok', 'u2']]);
  expect((await testState(page)).forkPrompts).toEqual([{ text: '第二轮：加上灰度开关', attachments: [] }]);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const forked = panelOf(page, 'fork-3');
  await expect(forked).toBeVisible();
  await expect(forked.locator('[data-role="user"]').last()).toContainText('第二轮：加上灰度开关');
});

test('the More menu fork still branches the whole conversation without sending anything', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', conversations: [conversation('c-fork', true)] });
  await openWorkbench(page);
  await expect(panelOf(page, 'c-fork')).toBeVisible();
  await openPaneMenuItem(page, '分叉为新会话');
  await expect.poll(async () => (await testState(page)).forks).toEqual([['c-fork', 'native-c-fork', null]]);
  const state = await testState(page);
  expect(state.forkPrompts).toEqual([null]);
  expect(state.prompts).toEqual([]);
  const forked = panelOf(page, 'fork-2');
  await expect(forked).toBeVisible();
  await expect(forked.locator('[data-item-id="u2"]')).toContainText('第二轮：加上灰度开关');
  await expect(inputOf(forked)).toHaveValue('');
});

test('a resend carries the pictures the host still holds; one it lost is named and regenerate waits for the edit', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const media = (id: string, messageId: string, available: boolean) => ({
    id, kind: 'image', mimeType: 'image/png', size: 68, messageId, toolCallId: null, source: 'user', available, reason: available ? null : 'oversize',
  });
  const withImage = (id: string, available: boolean) => {
    const base = conversation(id, true);
    const timeline = (base.timeline as Array<Record<string, unknown>>).map((item) => (item.id === 'u2'
      ? { ...item, attachments: [{ type: 'image', name: 'layout.png', delivery: null }, { type: 'file', name: 'src/app.ts', delivery: 'embedded' }] }
      : item));
    return { ...base, timeline, media: [media(`img-${id}`, 'u2', available)] } as never;
  };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [withImage('c-held', true), withImage('c-lost', false)],
    mediaData: { 'img-c-held': PNG },
  });
  await openWorkbench(page);

  // Held by the host: the picture and the file go with the edit, nothing is reported lost.
  await page.locator('[role="tab"][data-session-id="c-held"]').click();
  const held = panelOf(page, 'c-held');
  const editor = await openEditor(held, 'u2');
  await expect(held.locator('[data-acp-edit-notice]')).toHaveCount(0);
  await editor.fill('对照截图再改一次');
  await editor.press('Enter');
  await expect.poll(async () => (await testState(page)).forkPrompts).toEqual([{
    text: '对照截图再改一次',
    attachments: [{ type: 'image', mimeType: 'image/png', dataBase64: PNG }, { type: 'file', path: 'src/app.ts' }],
  }]);

  // Lost: regenerate does not send the text alone; it opens the editor naming the picture.
  await page.locator('[role="tab"][data-session-id="c-lost"]').click();
  const lost = panelOf(page, 'c-lost');
  await lost.locator('[data-item-id="m2"]').hover();
  await lost.locator('[data-acp-regenerate]').click();
  await expect(lost.locator('[data-item-id="u2"] [data-acp-edit-notice]')).toContainText('layout.png');
  await expect(lost.locator('[data-item-id="u2"] [data-acp-edit-input]')).toHaveValue('第二轮：加上灰度开关');
  expect((await testState(page)).forks).toHaveLength(1);
  await lost.locator('[data-item-id="u2"] [data-acp-edit-input]').press('Enter');
  await expect.poll(async () => (await testState(page)).forkPrompts.at(-1)).toEqual({
    text: '第二轮：加上灰度开关',
    attachments: [{ type: 'file', path: 'src/app.ts' }],
  });
});
