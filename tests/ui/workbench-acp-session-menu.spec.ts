import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, clickWorkbenchMenuItem, installAcpMock, openWorkbench, snapshot } from './acpMock';

/**
 * A conversation's session menu (R23): the row menu the session list already owns, reached
 * from a row, from the row's keyboard, and from the terminal surface. Everything it lists
 * acts on the row it was opened for — a right-click never moves the selection — and an
 * action the host did not report stays out of the list instead of failing after the click.
 */

const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const rowOf = (page: Page, id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`);
const menu = (page: Page) => page.getByRole('menu');
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true });

test('dismissing an occupied restore record stays closed when its batch completes', async ({ page }) => {
  const saved = { id: 'occupied', toolId: 'codex', interaction: 'acp', directory: 'C:/repo', mode: 'normal' };
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'kept' })],
    restoreFailures: [
      { session: saved, detail: '原会话正被另一个客户端占用。请在该客户端关闭会话，然后重试恢复。' },
      { session: { ...saved, id: 'other' }, detail: '另一个恢复结果' },
    ],
    holdRestoreReport: true,
  });
  await openWorkbench(page);
  const row = page.locator('[data-restore-row="occupied"]');
  await expect(row.getByRole('alert')).toContainText('另一个客户端占用');
  await expect(row.getByRole('button', { name: '重试恢复' })).toBeEnabled();
  await row.getByRole('button', { name: '不再恢复' }).click();
  await expect(row).toHaveCount(0);
  expect((await testState(page)).forgottenRestoreIds).toEqual(['occupied']);
  await page.evaluate(() => (window as any).__acpTest.releaseRestoreReport());
  await expect(page.locator('[data-restore-row="other"]').getByRole('alert')).toHaveText('另一个恢复结果');
  await expect(row).toHaveCount(0);
  await expect(rowOf(page, 'kept')).toBeVisible();
});

/** Two conversations: the first is on screen, the second waits in the list. */
async function twoConversations(page: Page, extra: Parameters<typeof installAcpMock>[1] = {}) {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({ id: 'a1', timeline: [agentMessage('a1-reply', 'first answer')] as never }),
      snapshot({ id: 'a2', directory: 'C:/work/repo', state: 'running', timeline: [agentMessage('a2-reply', 'second answer')] as never }),
    ],
    ...extra,
  });
  await openWorkbench(page);
  await expect(panelOf(page)).toBeVisible();
  if ((page.viewportSize()?.width ?? 1280) > 760) {
    await expect(rowOf(page, 'a2')).toBeVisible();
  }
}

test('a right-click on another row acts on that row and leaves the selection alone', async ({ page }) => {
  await twoConversations(page);
  await expect(rowOf(page, 'a1')).toHaveAttribute('aria-selected', 'true');

  await rowOf(page, 'a2').click({ button: 'right' });
  await expect(menu(page)).toBeVisible();
  await expect(menu(page)).toHaveAccessibleName('Codex 会话操作');
  // The row it was opened for is still the one the actions will touch, and the pane on
  // screen did not move: selecting it would fit its PTY and clear its unread mark.
  await expect(rowOf(page, 'a1')).toHaveAttribute('aria-selected', 'true');
  await expect(rowOf(page, 'a2')).toHaveAttribute('aria-selected', 'false');
  await expect(panelOf(page)).toBeVisible();

  await item(page, '标记待审阅').click();
  await expect(menu(page)).toBeHidden();
  await expect(page.locator('[data-marked] [role="tab"][data-session-id="a2"]')).toHaveCount(1);
  await expect(page.locator('[data-marked] [role="tab"][data-session-id="a1"]')).toHaveCount(0);
  await expect(rowOf(page, 'a1')).toHaveAttribute('aria-selected', 'true');

  // Pin is the same arrangement the list already persists, on the same row.
  await rowOf(page, 'a2').click({ button: 'right' });
  await item(page, '置顶').click();
  await expect(rowOf(page, 'a2').getByTitle('取消置顶')).toBeVisible();
  await expect(rowOf(page, 'a1')).toHaveAttribute('aria-selected', 'true');
  expect((await testState(page)).prompts).toEqual([]);
});

test('ending the turn from another row’s menu stops that row and never moves the selection', async ({ page }) => {
  await twoConversations(page);
  await expect(rowOf(page, 'a1')).toHaveAttribute('aria-selected', 'true');

  await rowOf(page, 'a2').click({ button: 'right' });
  await expect(page.locator('[data-acp-menu-end-turn]')).toBeVisible();
  await item(page, '结束本轮').click();
  await expect(menu(page)).toBeHidden();

  // The stop acts on the row the menu was opened for, and the pane on screen stays where
  // it was: selecting the other row would fit its PTY and clear its unread mark.
  await expect.poll(async () => (await testState(page)).cancels).toEqual(['a2']);
  await expect(rowOf(page, 'a1')).toHaveAttribute('aria-selected', 'true');
  await expect(rowOf(page, 'a2')).toHaveAttribute('aria-selected', 'false');
  await expect(panelOf(page)).toBeVisible();
});

test('collapsing a conversation moves its row and never stops the task behind it', async ({ page }) => {
  await twoConversations(page);
  await rowOf(page, 'a2').click({ button: 'right' });
  await item(page, '收起为后台').click();
  await expect(menu(page)).toBeHidden();

  // The row is listed as collapsed, and the task it holds keeps running: nothing was
  // closed, killed or interrupted to move it out of the way.
  await expect(page.locator('[data-collapsed="true"]')).toHaveCount(0);
  const collapsedToggle = page.getByRole('button', { name: /已收起/ });
  await expect(collapsedToggle).toBeVisible();
  await collapsedToggle.click();
  const collapsedRow = page.locator('[data-collapsed="true"] [role="tab"][data-session-id="a2"]');
  await expect(collapsedRow).toBeVisible();
  // The row wrapper keeps the state it had: a collapse only moves the list.
  await expect(page.locator('[data-collapsed="true"][data-running] [role="tab"][data-session-id="a2"]')).toHaveCount(1);
  const state = await testState(page);
  expect(state.closes).toEqual([]);
  expect(state.kills).toEqual([]);
  await expect(panelOf(page)).toBeVisible();

  // Restoring it puts the row back where it was.
  await collapsedRow.click({ button: 'right' });
  await item(page, '恢复关注').click();
  await expect(page.locator('[role="tab"][data-session-id="a2"][data-collapsed="true"]')).toHaveCount(0);
});

test('collapsing the conversation on screen keeps its row, and the list is one tab stop', async ({ page }) => {
  await twoConversations(page);
  await expect(rowOf(page, 'a1')).toHaveAttribute('aria-selected', 'true');
  // The arrows move between rows, so Tab leaves the list instead of walking through every session.
  await expect(rowOf(page, 'a1')).toHaveAttribute('tabindex', '0');
  await expect(rowOf(page, 'a2')).toHaveAttribute('tabindex', '-1');

  await rowOf(page, 'a1').click({ button: 'right' });
  await item(page, '收起为后台').click();
  await expect(menu(page)).toBeHidden();

  // The pane in front of the reader still shows it, so the folded section keeps that one row
  // rather than leaving the header and the list disagreeing about the current session.
  await expect(panelOf(page)).toBeVisible();
  const kept = page.locator('[data-group="collapsed"] [role="tab"][data-session-id="a1"]');
  await expect(kept).toBeVisible();
  await expect(kept).toHaveAttribute('aria-selected', 'true');

  // Another session still folds out of sight until the section is opened.
  await rowOf(page, 'a2').click({ button: 'right' });
  await item(page, '收起为后台').click();
  await expect(page.locator('[data-collapsed="true"] [role="tab"][data-session-id="a2"]')).toHaveCount(0);
  await page.getByRole('button', { name: /已收起/ }).click();
  await expect(page.locator('[data-collapsed="true"] [role="tab"][data-session-id="a2"]')).toBeVisible();
});

test('a new conversation and a terminal in the same directory keep the row’s tool and place', async ({ page }) => {
  await twoConversations(page);

  // The terminal fallback keeps the agent, the workspace and the directory, and never
  // resends the first prompt the conversation was opened with.
  await rowOf(page, 'a2').click({ button: 'right' });
  await clickWorkbenchMenuItem(page, '改用终端在此目录启动');
  await expect(menu(page)).toBeHidden();
  await expect.poll(async () => (await testState(page)).launches.length).toBe(1);
  expect((await testState(page)).launches[0]).toMatchObject({
    toolId: 'codex', projectId: null, directory: 'C:/work/repo', interaction: 'terminal', initialPrompt: null, sessionId: null,
  });
  expect((await testState(page)).prompts).toEqual([]);

  // A new conversation is the same place and the same agent, with nothing replayed: no
  // prompt is sent until the person writes one.
  await rowOf(page, 'a2').click({ button: 'right' });
  await clickWorkbenchMenuItem(page, '新开一个对话');
  await expect.poll(async () => (await testState(page)).launches.length).toBe(2);
  expect((await testState(page)).launches[1]).toMatchObject({
    toolId: 'codex', projectId: null, directory: 'C:/work/repo', interaction: 'acp', initialPrompt: null, sessionId: null, resumeLatest: false,
  });
  expect((await testState(page)).prompts).toEqual([]);
});

test('the row opens its menu from the keyboard, moves with the arrows and returns focus', async ({ page }) => {
  await twoConversations(page);
  await rowOf(page, 'a2').focus();
  await page.keyboard.press('Shift+F10');
  await expect(menu(page)).toBeVisible();
  // The first entry takes focus, so ArrowDown, Enter and Escape work without a Tab.
  await expect(item(page, '置顶')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(item(page, '标记待审阅')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(item(page, '置顶')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu(page)).toBeHidden();
  await expect(rowOf(page, 'a2')).toBeFocused();

  // The ContextMenu key reaches the same menu, and Enter applies the entry it points at.
  await page.keyboard.press('ContextMenu');
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(menu(page)).toBeHidden();
  await expect(rowOf(page, 'a2').getByTitle('取消置顶')).toBeVisible();
  await expect(rowOf(page, 'a1')).toHaveAttribute('aria-selected', 'true');
});

test('a right-click in the conversation acts on the selected text and leads on to the session menu', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
  await twoConversations(page);
  const reply = panelOf(page).locator('[data-item-id="a1-reply"]');
  await expect(reply).toContainText('first answer');

  // Select the reply's words (again, until the rendered Markdown has settled and keeps
  // them selected over a frame), then right-click on them. The text and the point to
  // click are read in the same frame: the lazily rendered Markdown can replace the plain
  // body between two separate reads and drop the selection the first one saw.
  let point = { x: 0, y: 0 };
  await expect.poll(async () => {
    const read = await reply.evaluate((node) => new Promise<{ text: string; x: number; y: number } | null>((resolve) => {
      const range = document.createRange();
      range.selectNodeContents(node.querySelector('p') ?? node);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const current = window.getSelection();
        const rect = current && current.rangeCount ? current.getRangeAt(0).getClientRects()[0] : null;
        resolve(rect ? { text: current!.toString(), x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null);
      }));
    }));
    if (read) point = { x: read.x, y: read.y };
    return read?.text ?? '';
  }).toContain('first answer');
  await page.mouse.click(point.x, point.y, { button: 'right' });
  // The menu can take focus and collapse the browser selection. Its actions
  // below must still use the text that was selected when it opened.
  await expect(menu(page)).toBeVisible();
  await expect(menu(page)).toHaveAccessibleName('对话菜单');
  await expect(page.getByRole('menuitem', { name: /^复制 / })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /查找“first answer/ })).toBeVisible();

  // Quoting puts the selection into this conversation's draft as a block quote; nothing is sent.
  await item(page, '引用到输入框').click();
  await expect(menu(page)).toBeHidden();
  const input = panelOf(page).locator('[data-acp-composer] textarea');
  await expect(input).toHaveValue('> first answer\n\n');
  expect((await testState(page)).prompts).toEqual([]);

  // Without a selection the menu offers find, and its last entry opens the session menu.
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await reply.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: /^查找对话内容/ })).toBeVisible();
  await item(page, '会话操作…').click();
  await expect(menu(page)).toHaveAccessibleName('终端操作');
  await item(page, '整理与视图').click();
  await expect(item(page, '置顶')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // The composer keeps the system edit menu: the pane does not open its own over it.
  await input.click({ button: 'right' });
  await expect(menu(page)).toBeHidden();
});

/** The same menu in the narrowest supported window, in both themes (R22/R23). */
function narrowMenu(theme: 'light' | 'dark') {
  test(`the menu stays inside a 720px window in the ${theme} theme`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 900 });
    await twoConversations(page, { theme });
    await page.locator('[data-narrow-session-trigger]').click();
    const row = rowOf(page, 'a2');
    await expect(row).toBeVisible();
    // A press at the window's bottom-right corner would push the list off it; the menu is
    // moved back inside instead, and a real MouseEvent carries the coordinates it is
    // placed from.
    await row.evaluate((node) => node.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 716, clientY: 896,
    })));
    await expect(menu(page)).toBeVisible();
    // The list is measured before it is placed, so it starts off-window. The reduced-motion
    // reset gives every element a 0.01ms transition, so the placed box settles a frame
    // later; read it once it is on screen.
    const placed = async () => (await menu(page).boundingBox()) ?? { x: -1000, y: -1000, width: 0, height: 0 };
    await expect.poll(async () => (await placed()).x).toBeGreaterThanOrEqual(8);
    const box = await placed();
    const size = page.viewportSize()!;
    expect(box.y).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(size.width - 4);
    expect(box.y + box.height).toBeLessThanOrEqual(size.height - 4);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
    await expect(menu(page)).toBeHidden();
  });
}

narrowMenu('light');
narrowMenu('dark');

test('an action the host never reported stays out of the menu, and a closed one keeps only what still works', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({ id: 'a1', state: 'ready', timeline: [] as never }),
      // The agent reports reading its history but not deleting from it.
      snapshot({ id: 'a2', state: 'idle' as never, timeline: [] as never, agent: {
        ...snapshot({ id: 'x' }).agent,
        sessionCapabilities: { list: true, resume: false, delete: false, close: false },
      } }),
      // A conversation that already ended: history cannot be read, no turn is running.
      snapshot({ id: 'a3', state: 'closed', endReason: 'exited', timeline: [] as never }),
    ],
  });
  await openWorkbench(page);
  await expect(panelOf(page)).toBeVisible();

  await rowOf(page, 'a2').click({ button: 'right' });
  // No turn is in flight, so there is nothing to stop and no entry pretending otherwise.
  await expect(page.locator('[data-acp-menu-end-turn]')).toHaveCount(0);
  await page.locator('[data-submenu-id="session-and-diagnostics"]').click();
  await expect(item(page, '历史会话…')).toBeVisible();
  await expect(page.locator('[data-acp-menu-delete-history]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  await rowOf(page, 'a3').click({ button: 'right' });
  await expect(item(page, '关闭会话')).toBeVisible();
  await expect(page.locator('[data-acp-menu-end-turn]')).toHaveCount(0);
  await page.locator('[data-submenu-id="session-and-diagnostics"]').click();
  await expect(item(page, '历史会话…')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // The same conversation with a turn in flight offers the stop, and deletion appears only
  // when the agent declares both reading and deleting.
  await page.evaluate(() => (window as any).__acpSessionState('a2', { state: 'running', agent: {
    protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false },
    sessionCapabilities: { list: true, resume: false, delete: true, close: false }, loadSession: false, authMethods: [],
    systemPrompt: { append: false, override: false }, logout: false,
  }, seq: 9 }));
  await rowOf(page, 'a2').click({ button: 'right' });
  await expect(page.locator('[data-acp-menu-end-turn]')).toBeVisible();
  await page.locator('[data-submenu-id="session-and-diagnostics"]').click();
  await expect(page.locator('[data-acp-menu-delete-history]')).toBeVisible();
  await expect(item(page, '删除历史会话…')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
});

test('row menu renames ACP sessions inline (Enter/Esc/clear) and opens read-only ACP peek (R4, R5)', async ({ page }) => {
  await twoConversations(page);

  // Rename via row menu: Enter commits and persists to cliora:workbench-session-names.
  await rowOf(page, 'a2').click({ button: 'right' });
  await item(page, '重命名会话').click();
  const input = page.locator('[data-session-rename-input="a2"]');
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();
  await input.fill('前端定制对话标题');
  await input.press('Enter');
  await expect(input).toHaveCount(0);
  await expect(rowOf(page, 'a2')).toContainText('前端定制对话标题');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-session-names') || '{}').a2)).toBe('前端定制对话标题');

  // Escape cancels rename without overwriting the committed name.
  await rowOf(page, 'a2').click({ button: 'right' });
  await item(page, '重命名会话').click();
  await expect(input).toBeVisible();
  await input.fill('不应保存的临时文本');
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(rowOf(page, 'a2')).toContainText('前端定制对话标题');

  // Read-only Peek displays the custom title in the peek bar and renders the ACP conversation read-only.
  await rowOf(page, 'a2').click({ button: 'right' });
  await item(page, '临时查看').click();
  const peekDialog = page.getByRole('dialog', { name: '临时查看' });
  await expect(peekDialog).toBeVisible();
  await expect(peekDialog).toContainText('前端定制对话标题');
  const peekBody = page.locator('[data-acp="true"][data-pane-session="a2"][data-peeking="true"]');
  await expect(peekBody).toBeVisible();
  await expect(peekBody).toContainText('second answer');
  await expect(peekBody.locator('[data-acp-composer]')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(peekDialog).toHaveCount(0);
  await expect(rowOf(page, 'a1')).toHaveAttribute('aria-selected', 'true');

  // Clearing the rename input restores the automatic title and removes the stored entry.
  await rowOf(page, 'a2').click({ button: 'right' });
  await item(page, '重命名会话').click();
  await input.fill('');
  await input.press('Enter');
  await expect(rowOf(page, 'a2')).not.toContainText('前端定制对话标题');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-session-names'))).toBeNull();
});
