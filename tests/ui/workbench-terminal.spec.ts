import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { draftCaretSettled } from './loadApp';
import { activeTerminalTheme, installPlatformFixture, installWorkbenchMock, openedUrls, openWorkbench, readScroll, resetWrites, workbenchRoot, writeLog, writes } from './workbenchMock';
import { chooseGridLayout, openGridPicker, openStageMenuGridEntry, stageMenuAction, toggleQuickInput } from './stageMenu';

test.beforeEach(async ({ page }) => {
  await installPlatformFixture(page);
});

async function toggleSplitViaStageMenu(page: Page) {
  const split = await page.locator('[data-pane-head]:visible').count() > 1;
  await chooseGridLayout(page, split ? '1' : '2h');
}

/**
 * Puts one terminal back to a fresh screen between the steps of a test: RIS drops history, mouse modes,
 * the alternate screen and the selection, and the recorded input, links and paths start empty.
 */
async function resetTerminal(page: Page, sessionId = 's1') {
  // xterm ignores a mousemove onto the cell it saw last, so leave from the last row.
  const box = (await page.locator(`[data-pane-session="${sessionId}"] .xterm-screen`).boundingBox())!;
  await page.mouse.move(box.x + box.width - 12, box.y + box.height - 6);
  await page.mouse.move(8, 8);
  await page.evaluate((id) => (window as unknown as { __output: (text: string, id: string) => void }).__output('\x1bcfresh-screen\r\n', id), sessionId);
  const pane = page.locator(`[data-pane-session="${sessionId}"]`);
  await expect(pane.locator('.xterm-rows > div').first()).toContainText('fresh-screen');
  await expect.poll(async () => (await readScroll(pane.locator('.xterm-scrollable-element'))).max).toBe(0);
  await expect(page.getByRole('button', { name: '回到最新输出' })).toHaveCount(0);
  await page.evaluate(() => {
    const host = window as unknown as Record<'__writes' | '__writeLog' | '__opened' | '__pathOpens', unknown[]>;
    for (const name of ['__writes', '__writeLog', '__opened', '__pathOpens'] as const) host[name].length = 0;
  });
  await page.locator('.xterm-helper-textarea:visible').first().focus();
}

test('terminal and quick input preserve session order while another session stays independent', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  const input = await openWorkbench(page);
  await page.evaluate(() => {
    let release = () => {};
    const ready = new Promise<void>(resolve => { release = resolve; });
    (window as unknown as { __writeLog: unknown[] }).__writeLog.length = 0;
    Object.assign(window, {
      __releaseWrite: release,
      __beforeWrite: async (id: string, text: string) => { if (id === 's1' && text === 'b') await ready; },
    });
  });
  await input.press('b');
  await input.press('Enter');
  await toggleQuickInput(page);
  const composer = page.getByRole('region', { name: '多行输入与提示词投递' });
  await composer.locator('textarea').fill('quick-command');
  await composer.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByRole('tab', { name: /Claude Code/ }).click();
  await page.locator('.xterm-helper-textarea:visible').press('x');
  await expect.poll(() => writeLog(page)).toEqual([{ sessionId: 's1', text: 'b' }, { sessionId: 's2', text: 'x' }]);
  await page.evaluate(() => (window as unknown as { __releaseWrite: () => void }).__releaseWrite());
  await expect.poll(() => writeLog(page)).toEqual([
    { sessionId: 's1', text: 'b' }, { sessionId: 's2', text: 'x' },
    { sessionId: 's1', text: '\r' }, { sessionId: 's1', text: 'quick-command\r' },
  ]);
});

test('a failed input reports its error and releases queued and later input', async ({ page }) => {
  const input = await openWorkbench(page);
  await page.evaluate(() => {
    let reject = (_error: Error) => {};
    const ready = new Promise<void>((_resolve, fail) => { reject = fail; });
    (window as unknown as { __writeLog: unknown[] }).__writeLog.length = 0;
    Object.assign(window, {
      __rejectWrite: () => reject(new Error('input-write-failed')),
      __beforeWrite: async (_id: string, text: string) => { if (text === 'b') await ready; },
    });
  });
  await input.press('b');
  await input.press('Enter');
  expect(await writeLog(page)).toEqual([{ sessionId: 's1', text: 'b' }]);
  await page.evaluate(() => (window as unknown as { __rejectWrite: () => void }).__rejectWrite());
  await expect(page.getByRole('alert')).toContainText('input-write-failed');
  await expect.poll(() => writeLog(page)).toEqual([{ sessionId: 's1', text: 'b' }, { sessionId: 's1', text: '\r' }]);
  await input.press('z');
  await expect.poll(() => writeLog(page)).toEqual([
    { sessionId: 's1', text: 'b' }, { sessionId: 's1', text: '\r' }, { sessionId: 's1', text: 'z' },
  ]);
});

async function pointForTerminalText(page: Page, text: string, last = false) {
  const locate = () => page.evaluate(({ text, last }) => {
    const rows = [...document.querySelectorAll<HTMLElement>('.xterm-rows > div')].filter((row) => row.getClientRects().length);
    if (last) rows.reverse();
    for (const row of rows) {
      const content = row.textContent ?? '';
      const start = content.indexOf(text);
      if (start < 0) continue;
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let offset = 0;
      let node = walker.nextNode();
      while (node) {
        const length = node.textContent?.length ?? 0;
        if (start >= offset && start < offset + length) {
          const range = document.createRange();
          range.setStart(node, start - offset);
          range.setEnd(node, start - offset + 1);
          const rect = range.getBoundingClientRect();
          if (rect.width && rect.height) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
        offset += length;
        node = walker.nextNode();
      }
    }
    return null;
  }, { text, last });
  await expect.poll(locate).not.toBeNull();
  return (await locate())!;
}

test('live output and idle waiting keep distinct activity icons in every workbench slot', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await page.setViewportSize({ width: 1280, height: 800 });
  await openWorkbench(page);
  const root = workbenchRoot(page);
  // Wide windows dock the session list in the app sidebar, outside the workbench root.
  const workbench = page.locator('.shell');
  const stage = page.getByRole('region', { name: '当前会话' });
  const stageIcon = stage.locator('[data-stage-icon]');
  const statusIcon = stageIcon.locator('[data-activity-slot="stage"]');
  const idleBox = await stageIcon.boundingBox();

  // A session at rest is its CLI icon alone, in the title bar as in the list.
  await expect(workbench.locator('[data-activity-icon]')).toHaveCount(0);
  await expect(stageIcon).toHaveAttribute('data-tone', 'idle');
  await expect(stageIcon).toHaveAttribute('title', /等待输入/);

  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('current output\r\n'));
  await expect(statusIcon).toHaveAttribute('data-activity-icon', 'live');
  await expect(workbench.locator('[data-activity-icon="live"]')).toHaveCount(2);
  await expect(workbench.locator('[data-activity-icon="idle"]')).toHaveCount(0);
  await expect(statusIcon.locator('svg')).toHaveAttribute('data-shape', 'live');
  await expect(stageIcon).toHaveAttribute('title', /正在输出/);
  expect(await stageIcon.boundingBox()).toEqual(idleBox);

  await toggleSplitViaStageMenu(page);
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('split output\r\n'));
  await expect(root.locator('[data-activity-slot="pane"][data-activity-icon="live"]')).toHaveCount(1);
  await expect(root.locator('[data-activity-slot="pane"]')).toHaveCount(1);
  await expect(stage.getByRole('img', { name: '正在输出', exact: true })).toBeVisible();
  await expect(stage.locator('[class*="paneHead"]').getByText('等待输入', { exact: true })).toBeAttached();

  const rail = page.getByRole('complementary', { name: '会话列表' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByRole('button', { name: '折叠侧栏', exact: true }).click();
  await expect(rail).toHaveAttribute('data-slim', 'true');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('compact output\r\n'));
  await expect(workbench.locator('[data-activity-slot="rail"][data-activity-icon="live"]')).toBeVisible();
  // Only what works or waits is marked in the folded list; an idle session is its icon alone.
  await expect(workbench.locator('[data-activity-slot="rail"]')).toHaveCount(1);
  const compactLive = rail.locator('[data-rail-icon][data-tone="live"]');
  await expect(compactLive.locator('[data-activity-slot="rail"][data-activity-icon="live"]')).toBeVisible();
  // R4: collapsed live tile uses one crisp state indicator without a second pulsing ::after ring.
  expect(await compactLive.evaluate(node => getComputedStyle(node, '::after').animationName)).toBe('none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await page.setViewportSize({ width: 640, height: 760 });
  await expect(root).toHaveAttribute('data-narrow', 'true');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('narrow output\r\n'));
  await expect(statusIcon).toHaveAttribute('data-activity-icon', 'live');
  await expect(stageIcon).toHaveAttribute('title', /正在输出/);
  await page.locator('[data-narrow-session-trigger]').click();
  await expect(page.locator('[data-activity-slot="rail"][data-activity-icon="live"]')).toHaveCount(1);
  await expect(page.locator('[data-activity-slot="rail"]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('reduced motion output\r\n'));
  await expect(statusIcon).toHaveAttribute('data-activity-icon', 'live');
  await expect(statusIcon.locator('svg')).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('animated output\r\n'));
  await expect(statusIcon).toHaveAttribute('data-activity-icon', 'live');
  await expect(statusIcon.locator('svg')).toHaveCSS('animation-name', /wbActivity/);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // The mark goes when the output rests, so it is written again.
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('still output\r\n'));
  await expect(statusIcon.locator('svg')).toHaveCSS('animation-name', 'none');
  await page.locator('.theme-cycle').click();
  await expect(activeTerminalTheme(page)).toHaveAttribute('data-term-theme', 'dark');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('dark output\r\n'));
  await expect(statusIcon.locator('svg')).toHaveAttribute('data-shape', 'live');

  await expect(stageIcon).toHaveAttribute('data-tone', 'idle');
  await expect(statusIcon).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __output: (text: string, id: string) => void }).__output('\u0007', 's2'));
  await page.locator('[data-narrow-session-trigger]').click();
  await expect(page.getByRole('tab', { name: /Claude Code/ }).locator('[data-activity-icon="bell"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(stageIcon).toHaveAttribute('data-tone', 'idle');
  await page.evaluate(() => (window as unknown as { __exit: (code: number) => void }).__exit(1));
  await expect(statusIcon).toHaveAttribute('data-activity-icon', 'error');
  await expect(stageIcon).toHaveAttribute('title', /异常/);

  await page.locator('[data-narrow-session-trigger]').click();
  await page.getByRole('tab', { name: /Claude Code/ }).click();
  await page.evaluate(() => (window as unknown as { __exit: (code: number, id: string) => void }).__exit(0, 's2'));
  await expect(stageIcon).toHaveAttribute('data-tone', 'ended');
  await expect(stageIcon).toHaveAttribute('title', /已结束/);
});

test('keys, copy and the context menus of one terminal act on what is selected and focused', async ({ page }) => {
  await openWorkbench(page);
  await test.step('Shift+Enter sends a line feed and Enter still submits', async () => {
    await page.keyboard.type('a');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.press('Enter');
    await expect.poll(() => writes(page)).toEqual(['a', '\n', '\r']);
  });
  await test.step('Ctrl+C copies a selection instead of interrupting, and interrupts without one', async () => {
    await resetTerminal(page);
    const canvas = page.getByRole('region', { name: '当前会话' }).locator('.xterm-screen');
    await canvas.click({ button: 'right' });
    const menu = page.getByRole('menu', { name: '终端操作' });
    await menu.getByRole('menuitem', { name: /全选/ }).click();
    await page.locator('.xterm-helper-textarea:visible').focus();
    await page.keyboard.press('Control+c');
    await page.waitForTimeout(100);
    expect(await writes(page)).toEqual([]);
    await page.keyboard.press('Control+c');
    await expect.poll(() => writes(page)).toEqual(['\u0003']);

    // The Win32 fixture's host-gesture filter must also keep Control+right menus.
    await page.keyboard.down('Control');
    await canvas.click({ button: 'right' });
    await page.keyboard.up('Control');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    // An application-dispatched event with the same modifier/button shape is
    // not the trusted host gesture and must still reach the product menu.
    const dispatched = await canvas.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, buttons: 1, ctrlKey: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 });
      node.dispatchEvent(event);
      return { constructor: event.constructor.name, trusted: event.isTrusted, button: event.button, buttons: event.buttons, ctrl: event.ctrlKey, clientX: event.clientX, clientY: event.clientY, pageX: event.pageX, pageY: event.pageY };
    });
    await expect(menu).toBeVisible();
    await test.info().attach('synthetic-contextmenu', { body: JSON.stringify({ event: dispatched, menu: await menu.boundingBox() }), contentType: 'application/json' });
    await menu.getByRole('menuitem', { name: /全选/ }).click();
  });
  await test.step('right-clicking the terminal offers text actions only, and session actions sit one step away', async () => {
    await resetTerminal(page);
    const canvas = page.getByRole('region', { name: '当前会话' }).locator('.xterm-screen');
    const menu = page.getByRole('menu', { name: '终端操作' });
    await canvas.click({ button: 'right' });
    // Nothing on right-click ends, restarts or re-files the session.
    for (const name of ['结束此会话', '再开一个', '标记待审阅', '收起为后台']) {
      await expect(menu.getByRole('menuitem', { name, exact: true })).toHaveCount(0);
    }
    await expect(menu.getByRole('menuitem', { name: /发送中断/ })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: /全选/ }).click();
    // With a selection the first actions are about that text.
    await canvas.click({ button: 'right' });
    await expect(menu.getByRole('menuitem').first()).toContainText('复制');
    await expect(menu.getByRole('menuitem', { name: /^查找“/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /全选/ })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: '会话操作…' }).click();
    await expect(menu.getByRole('menuitem', { name: '结束此会话', exact: true })).toBeVisible();
    // Text-only actions stay on the terminal surface right-click menu.
    await expect(menu.getByRole('menuitem', { name: '复制输出', exact: true })).toHaveCount(0);
    await menu.locator('[data-workbench-menu-more]').click();
    const subMenu = page.locator('[data-workbench-menu="submenu"]');
    await expect(subMenu.getByRole('menuitem', { name: '任务用量与费用', exact: true })).toHaveCount(0);
    await expect(subMenu.getByRole('menuitem', { name: '阅读与终端外观', exact: true })).toBeVisible();
    await expect(subMenu.getByRole('menuitem', { name: '键盘快捷键', exact: true })).toBeVisible();
    await expect(subMenu.getByRole('menuitem', { name: '在 Twiglane 中查看改动', exact: true })).toHaveCount(0);
  });
  await test.step('session actions are available from the rail card', async () => {
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-workbench-menu]')).toHaveCount(0);
    await page.getByRole('tab', { name: /Codex/ }).hover();
    await page.getByRole('button', { name: 'Codex 会话操作', exact: true }).click();
    const menu = page.getByRole('menu', { name: 'Codex 会话操作', exact: true });
    await expect(menu.getByRole('menuitem', { name: '置顶', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /Codex/ })).toBeFocused();
  });
});

// Apart from the copying above: what that leaves in the clipboard would be pasted here.
test('Ctrl+V pastes text and an invalid image reports an error without sending a shortcut', async ({ page }) => {
  await openWorkbench(page);
  const input = page.locator('.xterm-helper-textarea:visible');
  await page.keyboard.press('Control+v');
  await page.waitForTimeout(100);
  expect(await writes(page)).not.toContain('\u0016');
  // On Linux the key itself pastes what the browser's clipboard holds, which earlier tests may have filled.
  await resetWrites(page);
  await input.evaluate((node) => {
    const data = new DataTransfer();
    data.setData('text/plain', '粘贴的文本');
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => writes(page)).toEqual(['粘贴的文本']);
  await resetWrites(page);
  await input.evaluate((node) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' }));
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(page.getByRole('alert').filter({ hasText: '剪贴板图片转 PNG 失败' })).toBeVisible();
  expect(await writes(page)).toEqual([]);
});

test('the wheel scrolls history, or goes to a CLI that tracks the mouse, and never turns into arrow keys', async ({ page }) => {
  await openWorkbench(page);
  await test.step('the mouse wheel scrolls the native viewport when the CLI does not track the mouse', async () => {
    await page.evaluate(() => {
      const lines = Array.from({ length: 200 }, (_, index) => `line-${String(index).padStart(3, '0')}`).join('\r\n');
      (window as unknown as { __output: (text: string) => void }).__output(lines + '\r\n');
    });
    const viewport = page.locator('.xterm-scrollable-element');
    // remaining === 0 also matches the initial empty buffer. Wait for the final
    // output row and a positive range before recording the wheel's baseline.
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('line-199');
    await expect.poll(async () => (await readScroll(viewport)).max).toBeGreaterThan(0);
    await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(0);
    const scrollTop = async () => (await readScroll(viewport)).top;
    const box = await page.getByRole('region', { name: '当前会话' }).locator('.xterm-screen').boundingBox();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await resetWrites(page);
    const start = await scrollTop();
    await page.mouse.wheel(0, -600);
    await expect.poll(scrollTop).toBeLessThan(start);
    const up = await scrollTop();
    await page.mouse.wheel(0, 600);
    await expect.poll(scrollTop).toBeGreaterThan(up);
    expect(await writes(page)).toEqual([]);
  });
  await test.step('a mouse-tracking CLI receives the wheel, and Shift+wheel reads normal scrollback', async () => {
    await resetTerminal(page);
    // Grok enables wheel reporting and scrolls its own transcript. The unmodified wheel must
    // reach the CLI. Moving the xterm viewport instead opens a blank gap above the TUI.
    // Shift+wheel still reads normal-buffer scrollback for a CLI that ignores those reports.
    await page.evaluate(() => {
      const lines = Array.from({ length: 200 }, (_, index) => `line-${String(index).padStart(3, '0')}`).join('\r\n');
      (window as unknown as { __output: (text: string) => void }).__output('\u001b[?1002h' + lines + '\r\n');
    });
    const viewport = page.locator('.xterm-scrollable-element');
    const remaining = async () => (await readScroll(viewport)).remaining;
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('line-199');
    await expect.poll(async () => (await readScroll(viewport)).max).toBeGreaterThan(0);
    await expect.poll(remaining).toBeLessThan(3);
    const scrollTop = async () => (await readScroll(viewport)).top;
    const screen = page.getByRole('region', { name: '当前会话' }).locator('.xterm-screen');
    const box = await screen.boundingBox();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await resetWrites(page);
    const start = await scrollTop();
    await page.mouse.wheel(0, -600);
    await expect.poll(remaining).toBeLessThan(3);
    expect(await scrollTop()).toBe(start);
    expect((await writes(page)).some((item) => item.includes('\u001b[M'))).toBe(true);
    await expect(page.getByRole('button', { name: '回到最新输出' })).toHaveCount(0);

    await page.keyboard.down('Shift');
    await page.mouse.wheel(0, -600);
    await page.keyboard.up('Shift');
    await expect.poll(scrollTop).toBeLessThan(start);
    const up = await scrollTop();
    await page.mouse.wheel(0, 600);
    await expect.poll(scrollTop).toBeGreaterThan(up);
    const down = await scrollTop();
    await page.keyboard.down('Shift');
    await page.mouse.wheel(0, -900);
    await page.keyboard.up('Shift');
    await expect.poll(scrollTop).toBeLessThan(down);
  });
  await test.step('mouse-tracking terminal clicks are forwarded to the CLI', async () => {
    await resetTerminal(page);
    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\u001b[?1000hclick-target'));
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('click-target');
    const screen = page.getByRole('region', { name: '当前会话' }).locator('.xterm-screen');
    const box = await screen.boundingBox();
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await expect.poll(async () => (await writes(page)).some((item) => item.includes('\u001b[M'))).toBe(true);
  });
  await test.step('the wheel on a fullscreen TUI scrolls the CLI instead of the xterm viewport', async () => {
    await resetTerminal(page);
    await page.evaluate(() => {
      const lines = Array.from({ length: 40 }, (_, index) => `history-${index}`).join('\r\n');
      (window as unknown as { __output: (text: string) => void }).__output(`${lines}\r\n\u001b[?1049h\u001b[?1000h\u001b[Hgrok-transcript`);
    });
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('grok-transcript');
    const viewport = page.locator('.xterm-scrollable-element:visible');
    const scrollTop = async () => (await readScroll(viewport)).top;
    const screen = page.getByRole('region', { name: '当前会话' }).locator('.xterm-screen');
    const box = await screen.boundingBox();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await resetWrites(page);
    const start = await scrollTop();
    await page.mouse.wheel(0, -700);
    await page.mouse.wheel(0, -700);
    expect(await scrollTop()).toBe(start);
    expect((await writes(page)).some((item) => item.includes('\u001b[M'))).toBe(true);
    await expect(page.getByRole('button', { name: '回到最新输出' })).toHaveCount(0);
  });
  await test.step('the mouse wheel on the alternate screen never turns into arrow keys', async () => {
    await resetTerminal(page);
    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\u001b[?1049h\u001b[Halt-screen'));
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('alt-screen');
    const screen = page.getByRole('region', { name: '当前会话' }).locator('.xterm-screen');
    const box = await screen.boundingBox();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.wheel(0, -400);
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(150);
    expect(await writes(page)).toEqual([]);
  });
  await test.step('mouse-tracking TUI accelerates wheel scrolling into multiple atomic SGR reports', async () => {
    await resetTerminal(page);
    await page.evaluate(() => {
      (window as unknown as { __output: (text: string) => void }).__output('\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[Hcodex-tui');
    });
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('codex-tui');
    const screen = page.getByRole('region', { name: '当前会话' }).locator('.xterm-screen');
    const box = (await screen.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.evaluate(() => { (window as unknown as { __writeLog: unknown[] }).__writeLog.length = 0; });
    await page.mouse.wheel(0, -120);
    await expect.poll(async () => (await writeLog(page)).length).toBeGreaterThanOrEqual(2);
    const reports = await writeLog(page);
    expect(reports.every((item) => /^\x1b\[<64;\d+;\d+M$/.test(item.text))).toBe(true);
  });
});

test('a replayed session with long output opens scrolled to the latest line', async ({ page }) => {
  await installWorkbenchMock(page);
  const lines = Array.from({ length: 300 }, (_, index) => `line-${String(index).padStart(3, '0')}`).join('\r\n');
  await page.addInitScript((encoded) => {
    Object.assign(window, { __replayOverride: encoded });
  }, btoa(lines + '\r\nlatest-output-marker\r\n> '));
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('latest-output-marker');
  // The viewport parks on the latest output, not at the top of the scrollback.
  await expect.poll(async () => (await readScroll(page.locator('.xterm-scrollable-element'))).remaining).toBe(0);
  await expect(page.getByRole('button', { name: '回到最新输出' })).toHaveCount(0);
  const screen = await page.locator('.xterm-screen:visible').boundingBox();
  await page.mouse.move(screen!.x + screen!.width / 2, screen!.y + screen!.height / 2);
  await page.mouse.wheel(0, -480);
  const latest = page.getByRole('button', { name: '回到最新输出', exact: true });
  await expect(latest).toBeVisible();
  await latest.click();
  await expect.poll(async () => (await readScroll(page.locator('.xterm-scrollable-element:visible'))).remaining).toBe(0);
});

test('terminal links and paths open whole, only with Ctrl+click, and never from a stale line', async ({ page }) => {
  await openWorkbench(page);
  await test.step('terminal URLs require Ctrl+left click and preserve their complete target', async () => {
    const url = 'https://example.test/actions/runs/42?tab=tests#result';
    const unicode = 'https://example.test/文档';
    const balanced = 'https://example.test/a_(b)';
    await page.evaluate(({ url, unicode, balanced }) => {
      (window as unknown as { __output: (text: string) => void }).__output(`\r\nRelease (${url}).\r\n文档 ${unicode} ${balanced}\r\n`);
    }, { url, unicode, balanced });
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('Release');
    const point = await pointForTerminalText(page, url);
    const tooltip = page.getByRole('tooltip');
    await page.mouse.move(point.x, point.y);
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(url);
    await expect(tooltip).toContainText('Ctrl + 点击打开');
    await expect(page.locator('.xterm-cursor-pointer')).toHaveCount(0);
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(80);
    expect(await openedUrls(page)).toEqual([]);

    await page.keyboard.down('Control');
    await expect(page.locator('.xterm-cursor-pointer')).toHaveCount(1);
    await page.mouse.click(point.x, point.y, { button: 'middle' });
    expect(await openedUrls(page)).toEqual([]);
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up('Control');
    await expect.poll(() => openedUrls(page)).toEqual([url]);

    for (const target of [unicode, balanced]) {
      const next = await pointForTerminalText(page, target);
      await page.keyboard.down('Control');
      await page.mouse.click(next.x, next.y);
      await page.keyboard.up('Control');
    }
    await expect.poll(() => openedUrls(page)).toEqual([url, unicode, balanced]);
  });
  await test.step('the terminal opens only the parenthesized path before Chinese prose', async () => {
    await resetTerminal(page);
    const path = 'docs/sakullla-workflow/2026-12-21-chat-acp-mobile-relay/02-technical-solution.md';
    await page.evaluate((path) => (window as unknown as { __output: (text: string) => void })
      .__output(`\r\n工作流已创建，技术方案 (${path})已保存。\r\n`), path);
    const point = await pointForTerminalText(page, 'docs/');
    await page.mouse.move(point.x, point.y);
    await expect(page.getByRole('tooltip').locator('code')).toHaveText(path);
    await page.keyboard.down('Control');
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up('Control');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __pathOpens: Array<{ path: string }> })
      .__pathOpens.map(item => item.path))).toEqual([path]);
  });
  await test.step('a path split by a TUI row wrap opens whole from either painted row', async () => {
    await resetTerminal(page);
    const path = 'docs/requirements/2026-11-12-通用工作流可靠性与重复执行优化.md';
    const cut = path.indexOf('复');
    await page.evaluate(({ first, second }) => {
      (window as unknown as { __output: (text: string) => void }).__output(`\x1b[2;3H已生成并检查（${first}\x1b[3;5H${second}）。`);
    }, { first: path.slice(0, cut), second: path.slice(cut) });
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('复执行优化.md');
    const requests = () => page.evaluate(() => (window as unknown as { __pathOpens: Array<{ path: string }> }).__pathOpens.map(item => item.path));
    // The TUI painted two independent rows, not an xterm auto-wrap. Hovering either row's
    // visible fragment must reveal the whole path and send that whole path to the native layer.
    for (const label of ['与重', '复执行优化.md']) {
      const point = await pointForTerminalText(page, label);
      await page.mouse.move(point.x, point.y);
      await expect(page.getByRole('tooltip').locator('code')).toHaveText(path);
      await page.keyboard.down('Control');
      await page.mouse.click(point.x, point.y);
      await page.keyboard.up('Control');
      await page.mouse.move(8, 8);
    }
    await expect.poll(requests).toEqual([path, path]);
  });
  await test.step('a redrawn terminal line uses the new path instead of a cached target', async () => {
    await resetTerminal(page);
    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\r\nsrc/old.ts'));
    let point = await pointForTerminalText(page, 'src/old.ts');
    await page.mouse.move(point.x, point.y);
    await expect(page.getByRole('tooltip')).toContainText('src/old.ts');
    await page.mouse.move(8, 8);
    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\r\x1b[2Ksrc/new.ts'));
    point = await pointForTerminalText(page, 'src/new.ts');
    // xterm ignores a mousemove that returns to exactly its previous buffer cell.
    await page.mouse.move(point.x + 24, point.y);
    await page.mouse.move(point.x, point.y);
    await expect(page.getByRole('tooltip')).toContainText('src/new.ts');
    await page.keyboard.down('Control');
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up('Control');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __pathOpens: Array<{ path: string }> }).__pathOpens.map(item => item.path))).toEqual(['src/new.ts']);
  });
  await test.step('long output does not probe files and overlong logical lines keep the terminal responsive', async () => {
    await resetTerminal(page);
    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\r\n' + 'src/file.ts\r\n'.repeat(1000) + './' + 'a'.repeat(20_000) + '/last.txt\r\n'));
    // The final filename may straddle two physical rows; hover within the same
    // oversized logical line without depending on where the font wraps its tail.
    const point = await pointForTerminalText(page, 'aaaaaaaa', true);
    await page.mouse.move(point.x, point.y);
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __pathOpens: unknown[] }).__pathOpens)).toEqual([]);
    await resetWrites(page);
    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\x1b[6n'));
    await expect.poll(() => writes(page)).toContainEqual(expect.stringMatching(/^\x1b\[\d+;\d+R$/));
  });
  await test.step('OSC 8 links reveal their destination and report browser failures', async () => {
    await resetTerminal(page);
    const dialogs: string[] = [];
    page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
    const url = 'https://example.test/releases/v0.4.52';
    await page.evaluate((url) => {
      (window as unknown as { __output: (text: string) => void }).__output(`\r\n\u001b]8;;${url}\u001b\\发布说明\u001b]8;;\u001b\\\r\n`);
    }, url);
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('发布说明');
    const point = await pointForTerminalText(page, '发布说明');
    await page.mouse.move(point.x, point.y);
    await expect(page.getByRole('tooltip')).toContainText(url);
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(80);
    expect(await openedUrls(page)).toEqual([]);
    await page.keyboard.down('Control');
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up('Control');
    await expect.poll(() => openedUrls(page)).toEqual([url]);

    await page.evaluate(() => { (window as unknown as { __failOpen: boolean }).__failOpen = true; });
    await page.keyboard.down('Control');
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up('Control');
    await expect(page.getByRole('alert')).toContainText('浏览器不可用');
    await expect(page.getByRole('alert')).not.toContainText('输入没有送进当前会话');
    expect(dialogs).toEqual([]);
  });
});

test('switching sessions keeps focus, grid, unread marks and the reading position', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
  await test.step('switching back to a session does not resend its unchanged grid', async () => {
    const codex = page.getByRole('tab', { name: /Codex/ });
    const claude = page.getByRole('tab', { name: /Claude Code/ });
    const resizes = (id: string) => page.evaluate((sessionId) => (window as unknown as { __resizes: Array<{ sessionId: string }> }).__resizes.filter((item) => item.sessionId === sessionId).length, id);
    await expect.poll(() => resizes('s1')).toBeGreaterThan(0);
    await page.waitForTimeout(300);
    const settled = await resizes('s1');
    // Every resize makes an inline TUI repaint its live region; a repeat stacks the status lines.
    for (let round = 0; round < 3; round += 1) {
      await claude.click();
      await expect(claude).toHaveAttribute('aria-selected', 'true');
      await codex.click();
      await expect(codex).toHaveAttribute('aria-selected', 'true');
    }
    await page.waitForTimeout(300);
    expect(await resizes('s1')).toBe(settled);
  });
  await test.step('Ctrl+Tab cycles sessions and background output marks a card unread', async () => {
    const codex = page.getByRole('tab', { name: /Codex/ });
    const claude = page.getByRole('tab', { name: /Claude Code/ });
    await page.evaluate(() => (window as unknown as { __output: (text: string, id: string) => void }).__output('background work\r\n', 's2'));
    await expect(claude.locator('[class*="unreadDot"]')).toBeVisible();
    await expect(claude).toHaveAccessibleName(/有新输出/);
    await expect(codex.getByLabel('有新输出')).toHaveCount(0);
    await page.locator('.xterm-helper-textarea:visible').focus();
    await resetWrites(page);
    await page.keyboard.press('Control+Tab');
    await expect(claude).toHaveAttribute('aria-selected', 'true');
    await expect(claude.getByLabel('有新输出')).toHaveCount(0);
    await page.locator('.xterm-helper-textarea:visible').focus();
    await page.keyboard.press('Control+Shift+Tab');
    await expect(codex).toHaveAttribute('aria-selected', 'true');
    expect(await writes(page)).toEqual([]);
  });
  await test.step('switching sessions preserves a reading position while background output keeps arriving', async () => {
    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output(Array.from({ length: 240 }, (_, index) => `reading-row-${index}`).join('\r\n') + '\r\n'));
    const viewport = page.locator('[data-pane-session="s1"] .xterm-scrollable-element');
    await expect(page.locator('[data-pane-session="s1"] .xterm-accessibility-tree')).toContainText('reading-row-239');
    await expect.poll(async () => (await readScroll(viewport)).max).toBeGreaterThan(0);
    await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(0);
    const scrollbar = page.getByRole('scrollbar', { name: '终端滚动条', exact: true });
    await scrollbar.focus();
    await page.keyboard.press('Home');
    await expect.poll(async () => (await readScroll(viewport)).top).toBe(0);
    await expect(page.getByRole('button', { name: '回到最新输出', exact: true })).toBeVisible();
    await page.getByRole('tab', { name: /Claude Code/ }).click();
    for (let index = 0; index < 12; index++) {
      await page.evaluate(index => (window as unknown as { __output: (text: string, id: string) => void }).__output(`background-ordered-${index}\r\n`, 's1'), index);
    }
    await page.getByRole('tab', { name: /Codex/ }).click();
    await expect(viewport).toBeVisible();
    await expect.poll(async () => (await readScroll(viewport)).top).toBeLessThanOrEqual(1);
    await expect(page.getByRole('button', { name: '回到最新输出', exact: true })).toBeVisible();
    const terminalTree = page.locator('[data-pane-session="s1"] .xterm-accessibility-tree');
    // Explicitly returning to live output remains available after preserving history.
    await page.getByRole('button', { name: '回到最新输出', exact: true }).click();
    await expect(terminalTree).toContainText('background-ordered-11');
    await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(0);
  });
  await test.step('after a session switch a one-row wheel step survives the next TUI redraw', async () => {
    await resetTerminal(page);
    const pane = page.locator('[data-pane-session="s1"]');
    const viewport = pane.locator('.xterm-scrollable-element');
    const output = (text: string) => page.evaluate(value => {
      (window as unknown as { __output: (s: string) => void }).__output(value);
    }, text);
    await output('history\r\n'.repeat(160));
    await expect.poll(async () => (await readScroll(viewport)).max).toBeGreaterThan(80);
    await page.locator('[role="tab"][data-session-id="s2"]').click();
    await page.locator('[role="tab"][data-session-id="s1"]').click();
    await expect(viewport).toBeVisible();
    const scroll = pane.getByRole('scrollbar');
    // A small trackpad gesture in scrollback mode moves exactly one row.
    const screen = pane.locator('.xterm-screen');
    const top = await scroll.getAttribute('aria-valuenow');
    await screen.evaluate(node => {
      const rows = node.querySelectorAll('.xterm-rows > div').length;
      node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, shiftKey: true,
        deltaY: -Math.ceil(node.clientHeight / rows / 2) }));
    });
    await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(1);
    await output('\rstatus update\x1b[5n');
    await expect.poll(async () => (await writes(page)).join('')).toContain('\x1b[0n');
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(1);
    expect(await scroll.getAttribute('aria-valuenow')).not.toBe(top);
  });
});

test('restoration keeps selected and pinned sessions and runs once across page switches', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __twoSessions: true, __restoreReport: { restored: { previous: 's2' }, failures: [] } });
    localStorage.setItem('cliora:workbench-selected', 'previous');
    localStorage.setItem('cliora:workbench-rail-arrange', JSON.stringify({ pinned: ['previous'], order: [] }));
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  const navigation = page.getByRole('navigation', { name: '页面' });
  await navigation.getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('tab', { name: /Claude Code/ })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-rail-arrange')!).pinned)).toEqual(['s2']);
  await navigation.getByRole('button', { name: '首页', exact: true }).click();
  await navigation.getByRole('button', { name: '工作台', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { __restoreCalls: number }).__restoreCalls)).toBe(1);
});

test('ambiguous restoration lets the user choose a candidate without clearing other pending tabs', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, {
    __savedRestores: [
      { id: 'ambiguous', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', startedAt: 1, stoppedAt: 2, nativeId: null, accountId: null, contextId: null },
      { id: 'other', toolId: 'codex', projectId: null, directory: 'C:/other', mode: 'normal', startedAt: 1, stoppedAt: 2, nativeId: null, accountId: null, contextId: null },
    ],
    __restoreReport: { restored: {}, failures: [
    { session: { id: 'ambiguous', toolId: 'codex', directory: 'C:/work', mode: 'normal' }, detail: '发现多条可能的会话', candidates: [
      { nativeId: 'native-one', title: '第一个会话', startedAt: 1767225600000, updatedAt: 1767225600000 },
      { nativeId: 'native-two', title: '第二个会话', startedAt: 1767312000000, updatedAt: 1767312000000 },
    ] },
    { session: { id: 'other', toolId: 'codex', directory: 'C:/other', mode: 'normal' }, detail: '另一个待恢复', candidates: [] },
  ] } }));
  await openWorkbench(page);
  await page.getByRole('button', { name: '选择会话', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '选择要恢复的原会话' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: /第一个会话/ })).toBeVisible();
  await dialog.getByRole('button', { name: /第二个会话/ }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('发现多条可能的会话', { exact: false })).toHaveCount(0);
  await expect(page.getByText('另一个待恢复', { exact: false })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __restoreChoice: unknown }).__restoreChoice)).toEqual({ sessionId: 'ambiguous', nativeId: 'native-two' });
  expect(await page.evaluate(() => (window as unknown as { __restoreCalls: number }).__restoreCalls)).toBe(1);
});

/** The stage a workbench with saved records shows first: no live session, pending rows. */

/** More saved records than fit: the queue must scroll, not clip, at any window size. */

test('duplicate stays in the source directory with explicit terminal interaction, supports clone beside, and ended sessions keep both clone and restart', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __worktrees: [
        { name: 'shop', branch: 'main', path: 'C:/work', current: true },
        { name: 'shop-task', branch: 'task', path: 'C:/work-task', current: false },
      ],
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('codex-ready');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\x1b]0;feat: hello?\x07'));
  await expect(page.getByRole('region', { name: '当前会话' }).locator('h2')).toContainText('feat: hello?');
  await page.getByRole('button', { name: '更多终端操作' }).click();
  // The launch preference and prepare command live in Settings, not in the context menus.
  const terminal = page.getByRole('menu', { name: '终端操作' });
  await expect(terminal.getByRole('menuitem', { name: '再开一个', exact: true })).toBeVisible();
  await expect(terminal.getByRole('menuitemradio')).toHaveCount(0);
  await expect(terminal.getByRole('textbox', { name: '准备命令' })).toHaveCount(0);
  await terminal.getByRole('menuitem', { name: '再开一个', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __launches: Array<Record<string, unknown>> }).__launches.at(-1))).toMatchObject({
    worktreeIntent: 'given', directory: 'C:/work', interaction: 'terminal',
  });
  // Cloned session is placed directly after s1 in the rail.
  await expect(page.locator('[role="tab"][data-session-id="launched-1"]')).toBeVisible();
  const railIdsAfterClone = await page.locator('[role="tab"][data-session-id]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-session-id')));
  expect(railIdsAfterClone.indexOf('launched-1')).toBe(railIdsAfterClone.indexOf('s1') + 1);

  // R13: Session row menu removes clone/clone-beside and provides Open beside for existing sessions.
  await page.locator('[role="tab"][data-session-id="s1"]').click();
  await page.locator('[role="tab"][data-session-id="launched-1"]').click({ button: 'right' });
  const sessionMenu = page.getByRole('menu', { name: 'Codex 会话操作' });
  await expect(sessionMenu.getByRole('menuitemradio', { name: '新建工作树' })).toHaveCount(0);
  await expect(sessionMenu.getByRole('textbox', { name: '准备命令' })).toHaveCount(0);
  await expect(sessionMenu.getByRole('menuitem', { name: '并排再开一个', exact: true })).toHaveCount(0);
  await sessionMenu.locator('[data-session-menu-open-beside]').click();
  await expect(page.locator('[data-pane-session="s1"]')).toBeVisible();
  await expect(page.locator('[data-pane-session="launched-1"]')).toBeVisible();
  await page.getByRole('button', { name: /在工作树中新开会话/ }).click();
  await page.getByRole('menu', { name: '在工作树中新开会话' }).getByRole('menuitemradio', { name: /shop-task/ }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __launches: Array<Record<string, unknown>> }).__launches.at(-1))).toMatchObject({
    worktreeIntent: 'given', directory: 'C:/work-task', interaction: 'terminal',
  });
});

/** Worktree management (cleanup, setup command) opens as a dialog from the directory/branch capsule or Cmd+K (R13). */
async function openWorktreeSetup(page: Page) {
  await expect(page.getByRole('region', { name: '当前会话' })).toBeVisible();
  const gitChip = page.locator('[data-stage-git-chip]');
  if (await gitChip.count()) {
    await gitChip.click();
    await page.getByRole('menuitem', { name: /管理工作树/ }).click();
  } else {
    // The terminal takes the focus on its own. Before that Ctrl+K opens the palette, after it the shell gets Ctrl+K.
    await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('.xterm')))).toBe(true);
    await page.keyboard.press('Control+Shift+k');
    const palette = page.locator('[data-command-palette]');
    await expect(palette).toBeVisible();
    await palette.getByRole('combobox').fill('管理工作树');
    await palette.locator('[data-command-id="action:worktree-setup"]').click();
  }
  const setup = page.getByRole('dialog', { name: '管理工作树' });
  await expect(setup).toBeVisible();
  return setup;
}

test('removing worktrees: stale records at once, a git failure keeps its reason, a dirty one waits for confirmation', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __ledger: [
        { mainCheckout: 'C:/work', worktreePath: 'C:/work-gone-a', branch: 'gone-a', environment: 'prepared', missing: true },
        { mainCheckout: 'C:/work', worktreePath: 'C:/work-gone-b', branch: 'gone-b', environment: 'prepared', missing: true },
        { mainCheckout: 'C:/work', worktreePath: 'C:/work-gone-c', branch: 'gone-c', environment: 'prepared', missing: true },
        { mainCheckout: 'C:/work', worktreePath: 'C:/work-task', branch: 'feat-hello', environment: 'prepared' },
      ],
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const setup = await openWorktreeSetup(page);
  await test.step('a worktree another tool deleted is marked and can be forgotten, one or all at once', async () => {
    await expect(setup.getByText('目录已不存在')).toHaveCount(3);
    // A missing folder is never reported as an error that blocks removal.
    await expect(setup.getByRole('alert')).toHaveCount(0);
    const goneA = setup.getByRole('button', { name: /清理 gone-a/ });
    await expect(goneA).toHaveText('移除');
    await expect(setup.getByRole('button', { name: /清理 feat-hello/ })).toHaveText('清理');
    await goneA.click();
    const missing = page.getByRole('dialog', { name: '移除失效的工作树记录？' });
    await expect(missing).toContainText('C:/work-gone-a');
    await missing.getByRole('button', { name: '移除记录' }).click();
    await expect(setup.getByRole('button', { name: /清理 gone-a/ })).toHaveCount(0);
    await setup.getByRole('button', { name: '移除失效的 2 个' }).click();
    const batch = page.getByRole('dialog', { name: '移除这些失效记录？' });
    await expect(batch).toContainText('C:/work-gone-b');
    await expect(batch).not.toContainText('feat-hello');
    await batch.getByRole('button', { name: '移除 2 条失效记录' }).click();
    await expect(setup.getByText('目录已不存在')).toHaveCount(0);
    await expect(setup.getByRole('button', { name: /清理 feat-hello/ })).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __cleanups: unknown[] }).__cleanups)).toEqual([
      { path: 'C:/work-gone-a', confirm: false },
      { path: 'C:/work-gone-b', confirm: false },
      { path: 'C:/work-gone-c', confirm: false },
    ]);
  });
  await test.step('a git failure while removing a worktree keeps the reason on screen', async () => {
    await page.evaluate(() => Object.assign(window, { __cleanups: [], __cleanupError: 'Git 无法删除工作树：locked' }));
    await setup.getByRole('button', { name: /清理 feat-hello/ }).click();
    const confirm = page.getByRole('dialog', { name: '清理这个工作树？' });
    await expect(confirm).toContainText('C:/work-task');
    await confirm.getByRole('button', { name: '清理', exact: true }).click();
    await expect(confirm.getByRole('alert')).toContainText('locked');
    await confirm.getByRole('button', { name: '取消' }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __cleanups: unknown[] }).__cleanups)).toEqual([{ path: 'C:/work-task', confirm: false }]);
  });
  await test.step('removing a dirty worktree waits for confirmation and can be cancelled', async () => {
    await page.evaluate(() => Object.assign(window, { __cleanups: [], __cleanupError: undefined, __cleanupNeedsConfirm: true, __cleanupDetail: '将丢弃未提交的改动：\n?? note.txt' }));
    await setup.getByRole('button', { name: /清理 feat-hello/ }).click();
    const confirm = page.getByRole('dialog', { name: '清理这个工作树？' });
    await expect(confirm).toContainText('note.txt');
    await confirm.getByRole('button', { name: '取消' }).click();
    expect(await page.evaluate(() => (window as unknown as { __cleanups: Array<{ confirm: boolean }> }).__cleanups)).toEqual([]);
    // Cancelling keeps the management dialog open on the same list.
    await expect(setup).toBeVisible();
    await setup.getByRole('button', { name: /清理 feat-hello/ }).click();
    await page.getByRole('dialog', { name: '清理这个工作树？' }).getByRole('button', { name: '丢弃并清理' }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __cleanups: Array<{ confirm: boolean }> }).__cleanups)).toEqual([
      { path: 'C:/work-task', confirm: true },
    ]);
  });
});

test('GlobalInbox acts as the single waiting trigger across rail, slim rail, focus mode, and 720px narrow viewport (R5)', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await page.setViewportSize({ width: 1280, height: 800 });
  await openWorkbench(page);
  const root = workbenchRoot(page);
  const rail = page.getByRole('complementary', { name: '会话列表' });
  const stage = page.getByRole('region', { name: '当前会话' });
  const inboxTriggers = page.locator('[data-inbox-trigger]');
  const railInbox = rail.locator('[data-inbox-trigger]');
  const stageInbox = stage.locator('[data-inbox-trigger]');
  const selected = page.locator('[role="tab"][aria-selected="true"]');
  const bell = (id: string) => page.evaluate((sessionId) => {
    (window as unknown as { __output: (text: string, sessionId?: string) => void }).__output('\u0007', sessionId);
  }, id);
  const armClaude = async () => {
    await bell('s2');
    await expect(page.locator('[data-drag-id="s2"]')).toHaveAttribute('data-attention');
  };
  const backToCodex = async () => {
    await page.getByRole('tab', { name: /Codex/ }).click();
    await expect(selected).toHaveAttribute('data-session-id', 's1');
    await expect(page.locator('[data-attention]')).toHaveCount(0);
  };
  const jumpViaInbox = async (trigger: ReturnType<Page['locator']>) => {
    await trigger.click();
    const panel = page.locator('[data-global-inbox]');
    await expect(panel).toBeVisible();
    await panel.locator('[data-inbox-item="s2"] button').first().click();
    await expect(panel).toHaveCount(0);
  };

  await armClaude();
  // R5: No duplicate railAttention / stageAttention banners; GlobalInbox appears strictly once in rail header.
  await expect(page.locator('[data-rail-attention]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^\d+ 个会话等你处理$/ })).toHaveCount(0);
  await expect(railInbox).toHaveCount(1);
  await expect(stageInbox).toHaveCount(0);
  await expect(inboxTriggers).toHaveCount(1);
  await expect(railInbox.locator('[data-inbox-count="1"]')).toBeVisible();
  await jumpViaInbox(railInbox);
  await expect(selected).toHaveAttribute('data-session-id', 's2');
  const picked = 's2';
  await expect(page.locator('[data-drag-id="s2"]')).not.toHaveAttribute('data-attention');
  await expect(page.locator('[data-pane-session]')).toHaveCount(2);
  expect(await page.evaluate(() => ((window as unknown as { __launches?: unknown[] }).__launches ?? []).length)).toBe(0);

  // Focus mode: GlobalInbox moves to StageBar (still strictly 1 trigger).
  await backToCodex();
  await armClaude();
  await stageMenuAction(page, /^专注模式/);
  await expect(root).toHaveAttribute('data-focus-mode', 'true');
  await expect(rail).toHaveCount(0);
  await expect(stageInbox).toHaveCount(1);
  await expect(inboxTriggers).toHaveCount(1);
  await page.evaluate(() => { (window as unknown as { __writeLog: unknown[] }).__writeLog.length = 0; });
  await jumpViaInbox(stageInbox);
  const claudeInput = page.locator('[data-pane-session="s2"] .xterm-helper-textarea');
  await expect(claudeInput).toBeFocused();
  await claudeInput.press('z');
  await expect.poll(() => writeLog(page)).toContainEqual({ sessionId: picked, text: 'z' });
  expect((await writeLog(page)).filter((item) => item.text === 'z').map((item) => item.sessionId)).toEqual([picked]);
  await expect(page.locator('[data-pane-session]')).toHaveCount(2);
  expect(await page.evaluate(() => ((window as unknown as { __launches?: unknown[] }).__launches ?? []).length)).toBe(0);
  await stage.getByRole('button', { name: '退出专注模式（显示侧栏）' }).click();
  await expect(root).not.toHaveAttribute('data-focus-mode');
  await expect(selected).toHaveAttribute('data-session-id', picked);
  await expect(page.locator(`[data-drag-id="${picked}"]`)).not.toHaveAttribute('data-attention');

  // Slim collapsed rail: GlobalInbox moves to StageBar (strictly 1 trigger).
  await backToCodex();
  await armClaude();
  await page.getByRole('button', { name: '折叠侧栏', exact: true }).click();
  await expect(rail).toHaveAttribute('data-slim', 'true');
  await expect(railInbox).toHaveCount(0);
  await expect(stageInbox).toHaveCount(1);
  await expect(inboxTriggers).toHaveCount(1);
  await jumpViaInbox(stageInbox);
  await expect(selected).toHaveAttribute('data-session-id', picked);
  await expect(page.locator(`[data-drag-id="${picked}"]`)).not.toHaveAttribute('data-attention');

  // Narrow viewport with persisted slim rail (railSlim=true): opening the session drawer must
  // keep strictly 1 GlobalInbox trigger (moved into the drawer header, never duplicated in StageBar).
  await page.locator('[role="tab"][data-session-id="s1"]').click();
  await expect(selected).toHaveAttribute('data-session-id', 's1');
  await expect(page.locator('[data-attention]')).toHaveCount(0);
  await armClaude();
  await page.setViewportSize({ width: 720, height: 760 });
  await expect(page.locator('[data-narrow-session-trigger]')).toBeVisible();
  await expect(stageInbox).toHaveCount(1);
  await expect(inboxTriggers).toHaveCount(1);
  await page.locator('[data-narrow-session-trigger]').click();
  const narrowPopover = page.locator('[data-narrow-session-popover]');
  await expect(narrowPopover).toBeVisible();
  await expect(narrowPopover.locator('[data-inbox-trigger]')).toHaveCount(1);
  await expect(stageInbox).toHaveCount(0);
  await expect(inboxTriggers).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(narrowPopover).toHaveCount(0);
  await expect(stageInbox).toHaveCount(1);
  await expect(inboxTriggers).toHaveCount(1);
  await jumpViaInbox(stageInbox);
  await expect(page.locator(`[data-pane-session="${picked}"]`)).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(selected).toHaveAttribute('data-session-id', picked);
  await expect(page.locator(`[data-drag-id="${picked}"]`)).not.toHaveAttribute('data-attention');

  // Below 761px narrow viewport (expanded rail preference): GlobalInbox sits in StageBar (strictly 1 trigger, zero overflow).
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await expect(rail).not.toHaveAttribute('data-slim');
  await backToCodex();
  await armClaude();
  await page.setViewportSize({ width: 720, height: 760 });
  await expect(page.locator('[data-narrow-session-trigger]')).toBeVisible();
  await expect(page.locator('.sidebar').getByRole('tablist', { name: '会话列表' })).toHaveCount(0);
  await expect(stageInbox).toHaveCount(1);
  await expect(inboxTriggers).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await jumpViaInbox(stageInbox);
  await expect(page.locator(`[data-pane-session="${picked}"]`)).toBeVisible();
  await page.locator('[data-narrow-session-trigger]').click();
  await expect(selected).toHaveAttribute('data-session-id', picked);
  await expect(page.locator(`[data-drag-id="${picked}"]`)).not.toHaveAttribute('data-attention');
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(rail).toBeVisible();
  await backToCodex();
  await expect(inboxTriggers).toHaveCount(0);

  // The selected session's own bell when focused is ignored; background session triggers single inbox count.
  await page.evaluate(() => { document.hasFocus = () => true; });
  await bell('s1');
  await bell('s2');
  await expect(page.locator('[data-drag-id="s2"]')).toHaveAttribute('data-attention');
  await expect(page.locator('[data-drag-id="s1"]')).not.toHaveAttribute('data-attention');
  await expect(railInbox.locator('[data-inbox-count="1"]')).toBeVisible();
  await expect(stageInbox).toHaveCount(0);
});

test('quick input prepares a reference using only local authorization metadata', async ({ page }) => {
  await openWorkbench(page);
  await page.evaluate(() => {
    const app = window as unknown as { __secretCalls: string[]; __TAURI_INTERNALS__: { invoke: (command: string, args?: unknown) => Promise<unknown> } };
    app.__secretCalls = [];
    const invoke = app.__TAURI_INTERNALS__.invoke;
    app.__TAURI_INTERNALS__.invoke = (command: string, args?: unknown) => {
      if (command.includes('secret')) app.__secretCalls.push(command);
      if (command === 'secret_access_options') return Promise.resolve({
        cli: { executable: '/fixture/cliora', entry: '--cliora-internal-secret-cli-v1' },
        confirmWith: 'codex',
        installations: [{ id: 'local-fixture', kind: 'cli', revoked: false, targetId: null },
          { id: 'direct-fixture', kind: 'cli', revoked: false, directReadOnly: true, targetId: 'cliora-direct' }],
        directReads: [{ installationId: 'direct-fixture', secretId: '1f1f1f1f-aaaa-4bbb-8ccc-dddddddddddd', alias: '部署口令' }],
        grants: [{ installationId: 'local-fixture', secretId: '1f1f1f1f-aaaa-4bbb-8ccc-dddddddddddd', executorId: 'fixture-action', executorLabel: '部署', alias: '部署口令' }],
      });
      return invoke(command, args);
    };
  });
  await toggleQuickInput(page);
  const composer = page.getByRole('region', { name: '多行输入与提示词投递' });
  const reference = '{{cliora-secret:1f1f1f1f-aaaa-4bbb-8ccc-dddddddddddd}}';
  await composer.getByRole('textbox').fill(`部署前读取 ${reference}\n其余步骤照旧。`);
  await page.evaluate(() => { (window as unknown as { __writeLog: unknown[] }).__writeLog.length = 0; });
  await composer.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __writeLog: Array<{ sessionId: string; text: string }> }).__writeLog)).toEqual([
    { sessionId: 's1', text: expect.stringContaining('部署前读取 部署口令\n其余步骤照旧。') },
  ]);
  const outgoing = await page.evaluate(() => (window as unknown as { __writeLog: Array<{ text: string }> }).__writeLog[0].text);
  expect(outgoing).toContain('use --secret 1f1f1f1f-aaaa-4bbb-8ccc-dddddddddddd --executor fixture-action');
  expect(outgoing).toContain('--installation direct-fixture read --secret 1f1f1f1f-aaaa-4bbb-8ccc-dddddddddddd');
  expect(outgoing).toContain('--confirm-with codex');
  expect(outgoing).toContain('read_secret({ "handoffId":');
  expect(outgoing).not.toContain('--installation local-fixture read');
  expect(await page.evaluate(() => (window as unknown as { __secretCalls: string[] }).__secretCalls)).toEqual(['secret_access_options']);
  await expect(composer.getByRole('textbox')).toHaveValue('');
});

// Task state is shared by the rail, the title bar and the attention jump; it comes only from
// evidence (an adapter-recognized screen, a verified result, a mark), never from an idle prompt.
const approvalScreen = [
  'Would you like to run the following command?',
  '',
  '  $ rm -rf build',
  '',
  '\u203a 1. Yes, proceed (y)',
  '  2. Yes, and do not ask again',
  '  3. No, and tell Codex what to do differently (esc)',
  '',
  '  ? for shortcuts',
].join('\r\n');

/** One PTY chunk for a session, exactly as an output event delivers it. */

/** `rgb:ffff/0000/0000`, `rgb:ff/00/00` and `rgb:fff/000/000` all become `#ff0000`. */

/** Ask the real xterm palette for one slot and read back the single reply the CLI would receive. */

test('terminal context quote keeps full multi-line selection without touching clipboard and quick input guards empty submits, draft badge, clear, and history', async ({ page }) => {
  await page.addInitScript(() => {
    const writes: string[] = [];
    Object.assign(window, { __clipboardWrites: writes });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => { writes.push(text); },
        readText: async () => 'keep-my-clipboard',
      },
    });
  });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const multiLines = [
    'LINE1_ALPHA_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_END1',
    'LINE2_BETA_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_END2',
    'LINE3_GAMMA_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_END3',
    'LINE4_DELTA_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_END4',
  ];
  await page.evaluate((text) => {
    (window as unknown as { __output: (t: string) => void }).__output('\r\n' + text + '\r\n');
  }, multiLines.join('\r\n'));
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('LINE4_DELTA');

  // Select all via terminal surface right-click menu, then right-click again to quote into composer.
  const screen = page.locator('.xterm-screen:visible').first();
  await screen.click({ button: 'right' });
  const menu1 = page.getByRole('menu', { name: '终端操作', exact: true });
  await menu1.getByRole('menuitem', { name: '全选', exact: true }).click();
  await screen.click({ button: 'right' });
  const menu2 = page.getByRole('menu', { name: '终端操作', exact: true });
  await menu2.getByRole('menuitem', { name: '引用到快捷输入', exact: true }).click();

  const composer = stage.getByRole('region', { name: '多行输入与提示词投递' });
  const textarea = composer.getByRole('textbox');
  await expect(textarea).toBeFocused();
  const quoted = await textarea.inputValue();
  expect(quoted.length).toBeGreaterThan(150);
  for (const line of multiLines) expect(quoted).toContain(line);
  // System clipboard must stay untouched and no "已复制" toast should show.
  expect(await page.evaluate(() => (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites)).toEqual([]);
  await expect(stage.getByRole('status').filter({ hasText: '已复制' })).toHaveCount(0);

  // Clear button resets draft and disables submit; Enter on empty/whitespace sends nothing to PTY.
  await composer.getByRole('button', { name: '清空', exact: true }).click();
  await expect(textarea).toHaveValue('');
  await expect(textarea).toBeFocused();
  const sendBtn = composer.getByRole('button', { name: '发送', exact: true });
  await expect(sendBtn).toBeDisabled();
  await page.evaluate(() => { (window as unknown as { __writeLog: unknown[] }).__writeLog.length = 0; });
  await textarea.press('Enter');
  await textarea.fill('   ');
  await expect(sendBtn).toBeDisabled();
  await textarea.press('Enter');
  expect(await writes(page)).toEqual([]);

  // Collapsing with a non-empty draft marks the toolbar quick-input trigger with a visible draft indicator.
  await textarea.fill('line1');
  await textarea.press('Shift+Enter');
  await textarea.pressSequentially('line2');
  await expect(textarea).toHaveValue('line1\nline2');
  await textarea.fill('draft-kept-on-collapse');
  await textarea.press('Escape');
  await expect(composer).toHaveCount(0);
  const trigger = stage.getByRole('button', { name: '快捷输入', exact: true });
  await expect(trigger).toHaveAttribute('data-has-draft', 'true');
  await trigger.click();
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue('draft-kept-on-collapse');

  // Sending builds per-session history navigable via ArrowUp / ArrowDown.
  await draftCaretSettled(page);
  await textarea.fill('first-history-cmd');
  await sendBtn.click();
  await expect(textarea).toHaveValue('');
  await textarea.fill('second-history-cmd');
  await textarea.press('Enter');
  await expect(textarea).toHaveValue('');

  await textarea.press('ArrowUp');
  await expect(textarea).toHaveValue('second-history-cmd');
  await textarea.press('ArrowUp');
  await expect(textarea).toHaveValue('first-history-cmd');
  await textarea.press('ArrowDown');
  await expect(textarea).toHaveValue('second-history-cmd');
  await textarea.press('ArrowDown');
  await expect(textarea).toHaveValue('');
});

test('terminal find matches across soft wraps, locks scroll during streaming with decorations and scrollbar marks, and thumb drag preserves grab point', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 680 });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const longWrappedPath = '/srv/project/cliora/packages/very-long-module-name/sub/nested/directory/with/segments/softWrappedTargetFile.tsx';
  await page.evaluate((wrappedPath) => {
    const lines: string[] = [
      `wrapped-ref ${wrappedPath}`,
      'hit-000 target-keyword-alpha',
    ];
    for (let i = 1; i <= 140; i += 1) {
      lines.push(i % 45 === 0 ? `hit-${i} target-keyword-alpha` : `filler-row-${String(i).padStart(3, '0')}`);
    }
    (window as unknown as { __output: (t: string) => void }).__output('\r\n' + lines.join('\r\n') + '\r\n');
  }, longWrappedPath);
  const viewport = page.locator('.xterm-scrollable-element:visible');
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('filler-row-140');
  await expect.poll(async () => (await readScroll(viewport)).max).toBeGreaterThan(20);

  // 1. Soft-wrapped path spanning multiple physical rows is found as one match.
  await page.keyboard.press('Control+Shift+F');
  const find = stage.getByRole('searchbox', { name: '在终端输出中查找…' });
  await find.fill(longWrappedPath);
  await expect(stage).toContainText('1 / 1');

  // 2. Multi-hit search highlights current vs other hits (xterm decorations + scrollbar ticks)
  //    and locks the historical viewport position while live output streams.
  await find.fill('target-keyword-alpha');
  await expect(stage).toContainText(/^.*1 \/ 4/);
  await expect.poll(async () => (await readScroll(viewport)).top).toBeLessThan(15);
  await expect(page.locator('[data-scroll-away]')).toHaveCount(1);
  await expect(page.locator('[data-term-find-match="current"]').first()).toBeVisible();
  await expect(page.locator('[data-terminal-scroll-mark="current"]')).toHaveCount(1);
  await expect.poll(() => page.locator('[data-terminal-scroll-mark="other"]').count()).toBeGreaterThanOrEqual(2);

  const lockedTop = (await readScroll(viewport)).top;
  const maxBeforeStream = (await readScroll(viewport)).max;
  for (let batch = 0; batch < 5; batch += 1) {
    await page.evaluate((b) => {
      const chunk = Array.from({ length: 6 }, (_, i) => `live-stream-batch-${b}-line-${i}`).join('\r\n');
      (window as unknown as { __output: (t: string) => void }).__output(chunk + '\r\n');
    }, batch);
    await page.waitForTimeout(60);
  }
  await expect.poll(async () => (await readScroll(viewport)).max).toBeGreaterThan(maxBeforeStream + 20);
  // Viewport stayed locked near the historical match instead of snapping to the bottom.
  expect(Math.abs((await readScroll(viewport)).top - lockedTop)).toBeLessThanOrEqual(3);

  // 3. Close find, return to bottom, then verify thumb pointerdown grab offset doesn't jump
  //    and dragging to bottom aligns thumb bottom edge flush with track bottom.
  await find.press('Escape');
  await expect(page.locator('[data-terminal-scroll-mark]')).toHaveCount(0);
  await page.getByRole('button', { name: '回到最新输出', exact: true }).click();
  await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(0);

  const scrollbar = page.getByRole('scrollbar', { name: '终端滚动条', exact: true });
  await scrollbar.focus();
  await page.keyboard.press('Home');
  await expect.poll(async () => (await readScroll(viewport)).top).toBe(0);
  const thumb = scrollbar.locator('[class*="terminalScrollThumb"]');
  const thumbBoxAtTop = (await thumb.boundingBox())!;
  const trackBox = (await scrollbar.boundingBox())!;
  // Pressing the bottom-ish half of the thumb must not jump the buffer position.
  await page.mouse.move(thumbBoxAtTop.x + thumbBoxAtTop.width / 2, thumbBoxAtTop.y + thumbBoxAtTop.height * 0.75);
  await page.mouse.down();
  expect((await readScroll(viewport)).top).toBe(0);
  // Drag all the way to the bottom of the track.
  await page.mouse.move(trackBox.x + trackBox.width / 2, trackBox.y + trackBox.height, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(0);
  const thumbBoxAtBottom = (await thumb.boundingBox())!;
  expect(Math.abs((thumbBoxAtBottom.y + thumbBoxAtBottom.height) - (trackBox.y + trackBox.height))).toBeLessThanOrEqual(1.5);
});

test('rail search auto-expands folded ended group, Ctrl+Tab skips folded rows, inline rename persists and migrates, YOLO and narrow strip stay visible, hover actions never half-cover the state (R4)', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __twoSessions: true,
      __moreSessions: [
        { id: 's3', toolId: 'codex', projectId: null, directory: 'C:/work/extra-active', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 40_000 },
        { id: 's4', toolId: 'claude_code', projectId: null, directory: 'C:/work/ended-archive', mode: 'normal', running: false, exitCode: 0, startedAt: Date.now() - 90_000 },
      ],
      __restoreReport: { restored: { 'old-named-id': 's2' }, failures: [] },
    });
    if (!localStorage.getItem('cliora:workbench-rail-arrange')) {
      localStorage.setItem('cliora:workbench-rail-arrange', JSON.stringify({ pinned: [], order: ['s1', 's2', 's4'] }));
    }
    if (!localStorage.getItem('cliora:workbench-ended-collapsed')) {
      localStorage.setItem('cliora:workbench-ended-collapsed', 'true');
    }
    if (!localStorage.getItem('cliora:workbench-session-names')) {
      localStorage.setItem('cliora:workbench-session-names', JSON.stringify({ 'old-named-id': '迁移后的会话名' }));
    }
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await openWorkbench(page);

  const rail = page.getByRole('complementary', { name: '会话列表' });
  const stage = page.getByRole('region', { name: '当前会话' });

  // Restore migration: old-named-id migrated to s2 in localStorage and displays in rail.
  await expect(rail.locator('[role="tab"][data-session-id="s2"]')).toContainText('迁移后的会话名');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-session-names') || '{}'))).toEqual({ s2: '迁移后的会话名' });

  // YOLO is said once, on the title bar: the row keeps it in its hover text, not as a badge.
  await expect(rail.locator('[role="tab"][data-session-id="s2"] [data-mode="yolo"]')).toHaveCount(0);
  await expect(rail.locator('[role="tab"][data-session-id="s2"]')).toHaveAttribute('title', /YOLO/);

  // Hovering a running row, or focusing its actions, shows the row actions in the state slot.
  // The state either stays fully readable or steps out whole: it is never left half covered
  // (a running row once read as just '正' under the ⋯ button).
  await page.evaluate(() => (window as unknown as { __output: (t: string, id?: string) => void }).__output('\x1b]9;4;1;42\x07', 's1'));
  const s1Row = rail.locator('[data-drag-id="s1"]');
  const s1Meta = s1Row.locator('[class*="sessionMeta"]');
  await expect(s1Meta).toContainText('进度 42%');
  const stateSlot = () => s1Row.evaluate((row) => {
    const meta = row.querySelector<HTMLElement>('[class*="sessionMeta"]')!;
    const actions = row.querySelector<HTMLElement>('[class*="rowActions"]')!;
    const metaOpacity = Number(getComputedStyle(meta).opacity);
    if (Number(getComputedStyle(actions).opacity) !== 1 || metaOpacity !== 0 && metaOpacity !== 1) return 'settling';
    if (metaOpacity === 0) return 'replaced';
    // Still shown: no part of its text may sit under the actions.
    const cover = actions.getBoundingClientRect();
    const covered = [...meta.querySelectorAll('span')].some((part) => {
      const box = part.getBoundingClientRect();
      return box.width > 0 && box.right > cover.left && box.left < cover.right && box.bottom > cover.top && box.top < cover.bottom;
    });
    return covered ? 'covered' : 'visible';
  });
  await s1Row.hover();
  await expect.poll(stateSlot).toMatch(/^(replaced|visible)$/);
  await page.mouse.move(0, 0);
  await expect.poll(() => s1Meta.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
  await s1Row.getByRole('button', { name: /会话菜单|会话操作/ }).focus();
  await expect.poll(stateSlot).toMatch(/^(replaced|visible)$/);
  await s1Row.locator('[role="tab"]').focus();

  // Folded ended (s4) group starts hidden; Ctrl+Tab skips folded rows and only cycles s1 <-> s2.
  await expect(rail.locator('[role="tab"][data-session-id="s4"]')).toHaveCount(0);
  await expect(rail.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute('data-session-id', 's1');
  await page.keyboard.press('Control+Tab');
  await expect(rail.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute('data-session-id', 's2');
  await page.keyboard.press('Control+Tab');
  await expect(rail.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute('data-session-id', 's3');
  await page.keyboard.press('Control+Tab');
  await expect(rail.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute('data-session-id', 's1');

  // Searching temporarily expands matching folded ended and collapsed groups; clearing restores original fold state.
  const searchInput = rail.getByRole('searchbox');
  await searchInput.fill('ended-archive');
  await expect(rail.locator('[role="tab"][data-session-id="s4"]')).toBeVisible();
  await searchInput.fill('');
  await expect(rail.locator('[role="tab"][data-session-id="s4"]')).toHaveCount(0);

  // Inline rename via row menu updates rail & stage bar, persists across reload, and clears back to auto title.
  await rail.locator('[role="tab"][data-session-id="s1"]').click({ button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: '重命名会话', exact: true }).click();
  const renameInput = page.locator('[data-session-rename-input="s1"]');
  await expect(renameInput).toBeVisible();
  await renameInput.fill('发布前验收终端');
  await renameInput.press('Enter');
  await expect(rail.locator('[role="tab"][data-session-id="s1"]')).toContainText('发布前验收终端');
  await expect(stage.locator('header h2')).toContainText('发布前验收终端');
  await searchInput.fill('发布前验收');
  await expect(rail.locator('[role="tab"][data-session-id="s1"]')).toBeVisible();
  await searchInput.fill('');

  // Reload preserves the renamed session title.
  await page.reload();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(rail.locator('[role="tab"][data-session-id="s1"]')).toContainText('发布前验收终端');
  await expect(stage.locator('header h2')).toContainText('发布前验收终端');

  // Narrow 720px switcher popover keeps menu actions clickable on the selected session row (R7).
  await page.setViewportSize({ width: 720, height: 760 });
  await page.locator('[data-narrow-session-trigger]').click();
  const narrowPopover = page.locator('[data-narrow-session-popover]');
  await expect(narrowPopover).toBeVisible();
  const selectedPopoverRow = narrowPopover.locator('[data-drag-id="s1"][data-selected]');
  await selectedPopoverRow.hover();
  const popoverMenuBtn = selectedPopoverRow.locator('[class*="rowMenuBtn"]');
  await expect(popoverMenuBtn).toBeVisible();
  await popoverMenuBtn.click();
  const rowMenu = page.getByRole('menu');
  await expect(rowMenu).toBeVisible();

  // Ending the session via the popover row menu cleans up its stored custom name.
  await rowMenu.getByRole('menuitem', { name: '结束此会话', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '结束进程', exact: true }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-session-names') || '{}').s1 ?? null)).toBeNull();
});

test('split view supports pointer drag, keyboard resize, double-click 50/50 reset, find layer tracking, and pane swap (R5)', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await page.setViewportSize({ width: 1360, height: 800 });
  await openWorkbench(page);

  const stage = page.getByRole('region', { name: '当前会话' });
  await page.keyboard.press('Control+Shift+D');
  const resizer = stage.locator('[data-split-resizer]');
  await expect(resizer).toBeVisible();
  await expect(resizer).toHaveAttribute('aria-valuenow', '50');

  const paneS1 = stage.locator('[data-pane-session="s1"]');
  const paneS2 = stage.locator('[data-pane-session="s2"]');
  await expect(paneS1).toBeVisible();
  await expect(paneS2).toBeVisible();

  // Drag separator rightwards: left pane grows, right pane shrinks, both stay >= 320px.
  const resizerBox = (await resizer.boundingBox())!;
  await page.mouse.move(resizerBox.x + resizerBox.width / 2, resizerBox.y + resizerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(resizerBox.x + resizerBox.width / 2 + 120, resizerBox.y + resizerBox.height / 2, { steps: 6 });
  await page.mouse.up();

  await expect.poll(async () => Number(await resizer.getAttribute('aria-valuenow'))).toBeGreaterThan(55);
  await expect.poll(async () => {
    const [left, right] = await Promise.all([paneS1.boundingBox(), paneS2.boundingBox()]);
    if (!left || !right) return null;
    const gap = Math.abs(right.x - (left.x + left.width));
    return gap <= 2 && left.width > right.width + 80 && right.width >= 318;
  }).toBe(true);

  // Open Find in left pane (pane 0) while asymmetric: find bar stays strictly inside pane 0.
  await page.keyboard.press('Control+Shift+F');
  const findPanel = stage.getByRole('search');
  await expect(findPanel).toBeVisible();
  const findInput = findPanel.getByRole('searchbox');
  await expect(findInput).toBeFocused();
  await expect.poll(async () => {
    const [left, findBox] = await Promise.all([paneS1.boundingBox(), findPanel.boundingBox()]);
    if (!left || !findBox) return false;
    return findBox.x >= left.x - 1 && findBox.x + findBox.width <= left.x + left.width + 2;
  }).toBe(true);
  await findInput.press('Escape');
  await expect(findPanel).toHaveCount(0);

  // Keyboard resize on separator: ArrowLeft, ArrowRight, Home, End, and double-click resets to 50/50.
  await resizer.focus();
  await expect(resizer).toBeFocused();
  const beforeKey = Number(await resizer.getAttribute('aria-valuenow'));
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => Number(await resizer.getAttribute('aria-valuenow'))).toBeLessThan(beforeKey);
  await page.keyboard.press('End');
  const maxVal = Number(await resizer.getAttribute('aria-valuemax'));
  await expect(resizer).toHaveAttribute('aria-valuenow', String(maxVal));
  await page.keyboard.press('Home');
  const minVal = Number(await resizer.getAttribute('aria-valuemin'));
  await expect(resizer).toHaveAttribute('aria-valuenow', String(minVal));
  await resizer.dblclick();
  await expect(resizer).toHaveAttribute('aria-valuenow', '50');

  // Swap left & right panes via pane header button: positions exchange cleanly.
  const leftBefore = (await paneS1.boundingBox())!.x;
  const rightBefore = (await paneS2.boundingBox())!.x;
  expect(leftBefore).toBeLessThan(rightBefore);
  await paneS1.locator('[data-pane-head]').hover();
  await paneS1.locator('[data-pane-swap]').click();
  await expect.poll(async () => (await paneS2.boundingBox())!.x).toBeLessThan((await paneS1.boundingBox())!.x);
  // Focused session identity remains s1 after swapping.
  await expect(paneS1).toHaveAttribute('data-focused', 'true');
});

test('R2/R8: project-bound and standalone sessions in the same directory merge, and Dock attention clears on view and window focus', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __projects: [{ id: 'p-work', name: 'WorkRepo', path: 'C:/work', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }],
      __moreSessions: [
        { id: 's2', toolId: 'claude_code', projectId: 'p-work', directory: 'C:\\work\\', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() },
      ],
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();

  // R2: s1 (projectId: null, 'C:/work') and s2 (projectId: 'p-work', 'C:\\work\\') merge into 1 WorkRepo group.
  const group = page.locator('[data-group="dir:c:/work"]');
  await expect(group).toHaveCount(1);
  await expect(group).toContainText('WorkRepo');
  await expect(group.locator('[role="tab"]')).toHaveCount(2);

  const latestAttentionCount = () => page.evaluate(() => {
    const snaps = (window as unknown as { __attentionSnapshots?: Array<{ sessions?: Array<{ reason?: string | null }> }> }).__attentionSnapshots ?? [];
    const last = snaps[snaps.length - 1];
    return (last?.sessions ?? []).filter((entry) => entry.reason != null).length;
  });

  // R8: Background session bell raises Dock attention count to 1.
  await page.evaluate(() => (window as unknown as { __output: (text: string, id?: string) => void }).__output('\x07', 's2'));
  await expect.poll(latestAttentionCount).toBe(1);

  // Switching to s2 clears the bell and drops Dock attention count back to 0.
  await page.locator('[role="tab"][data-session-id="s2"]').click();
  await expect.poll(latestAttentionCount).toBe(0);

  // R8: If the selected session rings while window is unfocused, regaining focus clears it immediately.
  await page.evaluate(() => {
    const win = window as unknown as { __origHasFocus?: () => boolean; __output: (text: string, id?: string) => void };
    win.__origHasFocus = document.hasFocus.bind(document);
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    win.__output('\x07', 's2');
  });
  await expect.poll(latestAttentionCount).toBe(1);
  await page.evaluate(() => {
    const win = window as unknown as { __origHasFocus?: () => boolean };
    if (win.__origHasFocus) Object.defineProperty(document, 'hasFocus', { configurable: true, value: win.__origHasFocus });
    window.dispatchEvent(new Event('focus'));
  });
  await expect.poll(latestAttentionCount).toBe(0);
});

test('the title bar keeps the quick input of a running terminal and leaves the pane layout to More', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 800 });
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
  const bar = page.getByRole('region', { name: '当前会话' }).locator('header').first();
  const quick = bar.locator('[data-stage-quick-input]');
  const more = bar.locator('[data-tool="more"]');
  const panel = page.locator('[data-grid-picker-popover]');
  const canvas = page.locator('[data-grid-topology]');

  await test.step('one click opens and closes the quick input, and a kept draft is marked', async () => {
    await expect(quick).toHaveAttribute('aria-pressed', 'false');
    await expect(quick).not.toHaveAttribute('data-has-draft');
    await quick.click();
    const draft = page.getByRole('region', { name: '多行输入与提示词投递' }).getByRole('textbox');
    await expect(draft).toBeFocused();
    await expect(quick).toHaveAttribute('aria-pressed', 'true');
    await draft.fill('稍后发送');
    await quick.click();
    await expect(draft).toHaveCount(0);
    await expect(quick).toHaveAttribute('data-has-draft', 'true');
  });

  await test.step('More does not repeat the quick input and still sends Ctrl+C', async () => {
    await more.click();
    const menu = page.locator('[data-workbench-menu="root"]');
    await expect(menu.getByRole('menuitem', { name: /快捷输入/ })).toHaveCount(0);
    await resetWrites(page);
    await menu.locator('[data-stage-menu-interrupt]').click();
    await expect.poll(() => writes(page)).toEqual(['\u0003']);
  });

  await test.step('the layout panel works from the keyboard and gives the focus back to More', async () => {
    await expect(bar.locator('[data-topology-glyph]')).toHaveCount(0);
    await (await openStageMenuGridEntry(page)).press('Enter');
    await expect(panel.locator('[data-grid-topology-option="1"]')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(more).toBeFocused();
    await (await openStageMenuGridEntry(page)).press('Enter');
    await page.keyboard.press('ArrowDown');
    await expect(panel.locator('[data-grid-topology-option="2h"]')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(canvas).toHaveAttribute('data-grid-topology', '2h');
    await expect(more).toBeFocused();
    // More never stands open together with the panel it opened.
    await openGridPicker(page);
    await more.click();
    await expect(panel).toHaveCount(0);
    await expect(page.locator('[data-workbench-menu="root"]')).toBeVisible();
    await page.keyboard.press('Escape');
    const focused = page.locator('[data-pane-session][data-focused="true"]');
    const before = await focused.getAttribute('data-pane-session');
    await (await openGridPicker(page)).locator('[data-grid-next-pane]').click();
    await expect(panel).toHaveCount(0);
    await expect(focused).not.toHaveAttribute('data-pane-session', before!);
    // The menu of the terminal surface reaches the same panel, under the same button.
    await page.locator('.xterm-screen:visible').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: '会话操作…' }).click();
    await page.locator('[data-stage-menu-grid]').click();
    await expect(panel).toBeVisible();
    const [box, anchor] = [(await panel.boundingBox())!, (await more.boundingBox())!];
    expect(box.y).toBeGreaterThanOrEqual(anchor.y + anchor.height);
    expect(Math.abs(box.x + box.width - (anchor.x + anchor.width))).toBeLessThanOrEqual(9);
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await chooseGridLayout(page, '1');
    await expect(canvas).toHaveAttribute('data-grid-topology', '1');
  });

  await test.step('an ended terminal has no quick input', async () => {
    await page.getByRole('tab', { name: /Codex/ }).click();
    await expect(quick).toBeVisible();
    await page.evaluate(() => (window as unknown as { __exit: (code: number) => void }).__exit(0));
    await expect(quick).toHaveCount(0);
  });
});

for (const locale of ['zh', 'en'] as const) {
  test(`the title bar fits its quick input and a readable name at both widths and themes (${locale})`, async ({ page }) => {
    await page.addInitScript((language) => {
      localStorage.setItem('cliora:language', language);
      Object.assign(window, { __twoSessions: true });
    }, locale);
    await page.setViewportSize({ width: 1360, height: 800 });
    await openWorkbench(page, locale === 'en');
    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\x1b]0;Write the export API | work\x07'));
    const bar = page.locator('header[class*="stageBar"]');
    const quick = bar.locator('[data-stage-quick-input]');
    await expect(bar.locator('h2')).toContainText('Write the export API');
    await expect(quick).toHaveAccessibleName(locale === 'en' ? 'Quick input' : '快捷输入');
    for (const width of [1360, 720]) {
      await page.setViewportSize({ width, height: 800 });
      const label = quick.getByText(locale === 'en' ? 'Quick input' : '快捷输入', { exact: true });
      await expect(label).toBeVisible({ visible: width === 1360 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        await expect.poll(() => bar.evaluate((element) => {
          const frame = element.getBoundingClientRect();
          const buttons = [...element.querySelectorAll('button')].map((node) => node.getBoundingClientRect()).filter((box) => box.width > 0);
          const name = element.querySelector('h2')!.getBoundingClientRect();
          const tools = element.querySelector('[role="toolbar"]')!.getBoundingClientRect();
          return {
            inside: buttons.every((box) => box.left >= frame.left - 1 && box.right <= frame.right + 1 && box.right <= innerWidth),
            page: document.documentElement.scrollWidth <= innerWidth,
            name: name.width >= 120 && name.right <= tools.left,
          };
        }), `${width} ${theme}`).toEqual({ inside: true, page: true, name: true });
      }
    }
  });
}
