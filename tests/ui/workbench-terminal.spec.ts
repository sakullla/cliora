import type { Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { draftCaretSettled } from './loadApp';
import {
  activeTerminalTheme,
  hiddenCursorOutput,
  installPlatformFixture,
  installWorkbenchMock,
  openAppearanceDialog,
  openedUrls,
  openShortcutsDialog,
  openWorkbench,
  readScroll,
  resetWrites,
  workbenchRoot,
  writeLog,
  writes,
} from './workbenchMock';

test.beforeEach(async ({ page }) => {
  await installPlatformFixture(page);
});

async function openFindViaStageMenu(page: Page) {
  await page.locator('[data-tool="more"]').click();
  const root = page.locator('[data-workbench-menu="root"]');
  await expect(root).toBeVisible();
  await root.locator('[data-stage-menu-find]').click();
}

async function toggleSplitViaStageMenu(page: Page) {
  const trigger = page.locator('[data-grid-picker-trigger]');
  const active = (await trigger.getAttribute('data-active')) === 'true';
  await trigger.click();
  await page.locator(`[data-grid-topology-option="${active ? '1' : '2h'}"]`).click();
}

test('terminal code loads on demand and an opening request survives the first module load', async ({ page }) => {
  await installWorkbenchMock(page);
  let loads = 0;
  let release = () => {};
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/SessionWorkbench-*.js', async route => { loads++; await ready; await route.continue(); });
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: '页面' })).toBeVisible();
  // Default workbench landing starts loading SessionWorkbench once; an opening request queued mid-load survives without a second fetch.
  await expect.poll(() => loads).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cliora:open-remote-session-request', { detail: { toolId: 'codex', targetId: 'local' } })));
  expect(loads).toBe(1);
  release();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher).toContainText('Codex');
});
test('CLI output and terminal replies do not wait for project, host or settings discovery', async ({ page }) => {
  await installWorkbenchMock(page, true);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('codex-ready');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\x1b[6n'));
  await expect.poll(() => writes(page)).toContainEqual(expect.stringMatching(/^\x1b\[\d+;\d+R$/));
  // Auxiliary data finishing later must not overwrite an exit received meanwhile.
  await page.evaluate(() => (window as unknown as { __exit: (code: number) => void }).__exit(0));
  await page.evaluate(() => (window as unknown as { __releaseStartup: () => void }).__releaseStartup());
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText('此会话进程已结束');
});

test('shell current-directory metadata updates the visible path without parsing ordinary output', async ({ page }) => {
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText('C:/work');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\x1b]7;file:///C:/cliora%20project\x07'));
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText('C:\\cliora project');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('ordinary text C:/ignored'));
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText('C:\\cliora project');
});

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
  await page.getByRole('button', { name: '快捷输入', exact: true }).click();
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

test('Codex completion, idle redraws and protocol traffic do not masquerade as active turns', async ({ page }) => {
  await openWorkbench(page);
  const status = page.locator('[data-activity-slot="stage"]');
  const output = (text: string) => page.evaluate((text) => (window as unknown as { __output: (text: string) => void }).__output(text), text);
  // Use the bottom of the current screen, just as the native TUI does.
  const footer = '\u001b[999;1H\r\n› Ask Codex to do anything\r\n\r\ngpt-6 · project\r\n? for shortcuts';
  await output('\u001b[2J\u001b[HWorked for 9m 1s' + footer);
  await expect(status).toHaveAttribute('data-activity-icon', 'idle');
  for (let frame = 0; frame < 4; frame++) {
    await output('\u001b[HWelcome ' + frame + footer);
    await page.waitForTimeout(120);
    await expect(status).toHaveAttribute('data-activity-icon', 'idle');
  }
  await output('\u001b[2J\u001b[H\u001b[999;1H\r\n• Working (esc to interrupt)\r\n› \r\n? for shortcuts');
  await expect(status).toHaveAttribute('data-activity-icon', 'live');
  // A silent tool outlasts the old 1.5 second byte timeout.
  await page.waitForTimeout(350);
  await expect(status).toHaveAttribute('data-activity-icon', 'live');
  await output('\u001b[2J\u001b[HComplete' + footer);
  await expect(status).toHaveAttribute('data-activity-icon', 'idle');
  await output('\u001b[?25h\u001b[6n\u001b]2;project\u0007');
  await page.waitForTimeout(120);
  await expect(status).toHaveAttribute('data-activity-icon', 'idle');
});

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
  const idleBox = await statusIcon.boundingBox();

  await expect(workbench.locator('[data-activity-icon="idle"]')).toHaveCount(3);
  await expect(statusIcon.locator('svg')).toHaveAttribute('data-shape', 'idle');
  await expect(statusIcon.locator('circle')).toBeVisible();
  await expect(stageIcon).toHaveAttribute('title', /等待输入/);

  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('current output\r\n'));
  await expect(statusIcon).toHaveAttribute('data-activity-icon', 'live');
  await expect(workbench.locator('[data-activity-icon="live"]')).toHaveCount(2);
  await expect(workbench.locator('[data-activity-icon="idle"]')).toHaveCount(1);
  await expect(statusIcon.locator('svg')).toHaveAttribute('data-shape', 'live');
  await expect(stageIcon).toHaveAttribute('title', /正在输出/);
  expect(await statusIcon.boundingBox()).toEqual(idleBox);

  await toggleSplitViaStageMenu(page);
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('split output\r\n'));
  await expect(root.locator('[data-activity-slot="pane"][data-activity-icon="live"]')).toHaveCount(1);
  await expect(root.locator('[data-activity-slot="pane"][data-activity-icon="idle"]')).toHaveCount(1);
  await expect(stage.getByRole('img', { name: '正在输出', exact: true })).toBeVisible();
  await expect(stage.getByRole('img', { name: '等待输入', exact: true })).toBeVisible();

  const rail = page.getByRole('complementary', { name: '会话列表' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByRole('button', { name: '折叠侧栏', exact: true }).click();
  await expect(rail).toHaveAttribute('data-slim', 'true');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('compact output\r\n'));
  await expect(workbench.locator('[data-activity-slot="rail"][data-activity-icon="live"]')).toBeVisible();
  await expect(workbench.locator('[data-activity-slot="rail"][data-activity-icon="idle"]')).toBeVisible();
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
  await expect(page.locator('[data-activity-slot="rail"][data-activity-icon="idle"]')).toHaveCount(1);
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
  await expect(statusIcon.locator('svg')).toHaveCSS('animation-name', 'none');
  await page.locator('.theme-cycle').click();
  await expect(activeTerminalTheme(page)).toHaveAttribute('data-term-theme', 'dark');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('dark output\r\n'));
  await expect(statusIcon.locator('svg')).toHaveAttribute('data-shape', 'live');

  await expect(statusIcon).toHaveAttribute('data-activity-icon', 'idle');
  await expect(statusIcon.locator('svg')).toHaveAttribute('data-shape', 'idle');
  await page.evaluate(() => (window as unknown as { __output: (text: string, id: string) => void }).__output('\u0007', 's2'));
  await page.locator('[data-narrow-session-trigger]').click();
  await expect(page.getByRole('tab', { name: /Claude Code/ }).locator('[data-activity-icon="bell"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(statusIcon).toHaveAttribute('data-activity-icon', 'idle');
  await page.evaluate(() => (window as unknown as { __exit: (code: number) => void }).__exit(1));
  await expect(statusIcon).toHaveAttribute('data-activity-icon', 'error');
  await expect(stageIcon).toHaveAttribute('title', /异常/);

  await page.locator('[data-narrow-session-trigger]').click();
  await page.getByRole('tab', { name: /Claude Code/ }).click();
  await page.evaluate(() => (window as unknown as { __exit: (code: number, id: string) => void }).__exit(0, 's2'));
  await expect(statusIcon).toHaveAttribute('data-activity-icon', 'ended');
  await expect(stageIcon).toHaveAttribute('title', /已结束/);
});

for (const width of [1280]) {
  test(`English activity states preserve status and title geometry at ${width}px`, async ({ page }) => {
    await page.addInitScript(() => { localStorage.setItem('cliora:language', 'en'); });
    await page.setViewportSize({ width, height: 800 });
    await openWorkbench(page, true);
    const root = workbenchRoot(page);
    const stage = page.getByRole('region', { name: 'Current session' });
    const statusIcon = stage.locator('[data-stage-icon] [data-activity-slot="stage"]');
    const title = stage.getByRole('heading', { level: 2 });
    const longTitle = 'A deliberately long session title that must remain truncated while output activity changes';
    const readLayout = () => page.evaluate(() => {
      const box = (element: Element) => {
        const rect = element.getBoundingClientRect();
        return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
      };
      const icon = document.querySelector('[data-stage-icon]')!;
      const heading = icon.parentElement!.querySelector('h2')!;
      return {
        icon: box(icon),
        title: box(heading),
      };
    });
    const setLongTitle = async () => {
      await page.evaluate((value) => {
        (window as unknown as { __output: (text: string) => void }).__output('\u001b]2;' + value + '\u0007');
      }, longTitle);
      await expect(title).toContainText('A deliberately long session title');
    };
    const expectStableState = async (tone: string, layout: { icon: { x: number; y: number; width: number; height: number }; title: { x: number; y: number; width: number; height: number } }) => {
      await expect(statusIcon).toHaveAttribute('data-activity-icon', tone);
      await expect.poll(readLayout).toEqual(layout);
    };

    await setLongTitle();
    await expect(title).toContainText('A deliberately long session title');
    await expect(statusIcon).toHaveAttribute('data-activity-icon', 'idle');
    if (width <= 720) {
      expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    } else {
      await expect(title).toContainText('…');
    }
    const idleLayout = await readLayout();

    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('current output\r\n'));
    await expectStableState('live', idleLayout);
    await expectStableState('idle', idleLayout);
    await page.evaluate(() => {
      document.hasFocus = () => false;
      (window as unknown as { __output: (text: string) => void }).__output('\u0007');
    });
    await expectStableState('bell', idleLayout);
    await page.evaluate(() => { document.hasFocus = () => true; });
    await page.evaluate(() => (window as unknown as { __exit: (code: number) => void }).__exit(1));
    await expectStableState('error', idleLayout);

    await page.reload();
    await page.getByRole('navigation', { name: 'Pages' }).getByRole('button', { name: 'Workbench', exact: true }).click();
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('codex-ready');
    await setLongTitle();
    await expectStableState('idle', idleLayout);
    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('final output\r\n'));
    await expectStableState('live', idleLayout);
    await page.evaluate(() => (window as unknown as { __exit: (code: number) => void }).__exit(0));
    await expectStableState('ended', idleLayout);

    for (const nextWidth of [720]) {
      await page.setViewportSize({ width: nextWidth, height: 800 });
      if (nextWidth <= 720) await expect(root).toHaveAttribute('data-narrow', 'true');
      if (nextWidth <= 620) await expect(root).toHaveAttribute('data-compact', 'true');
      await expect(stage.locator('footer')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    }
  });
}

test('session actions are available from the rail card', async ({ page }) => {
  await openWorkbench(page);
  await page.getByRole('tab', { name: /Codex/ }).hover();
  await page.getByRole('button', { name: 'Codex 会话操作', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Codex 会话操作', exact: true });
  await expect(menu.getByRole('menuitem', { name: '置顶', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /Codex/ })).toBeFocused();
});

for (const split of [false]) {
test(`the session rail moves through sessions with vertical arrow keys${split ? ' in split view' : ''}`, async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
  if (split) await toggleSplitViaStageMenu(page);
  const codex = page.getByRole('tab', { name: /Codex/ });
  const claude = page.getByRole('tab', { name: /Claude Code/ });
  await codex.focus();
  await page.evaluate(() => {
    const targets: string[] = [];
    Object.assign(window, { __railFocusTargets: targets });
    document.addEventListener('focusin', (event) => {
      const target = event.target as HTMLElement;
      targets.push(target.dataset.sessionId ?? target.tagName);
    });
  });
  // Drain scheduled terminal activation work so transient focus theft cannot
  // hide behind a later animation frame that restores the tab focus.
  const settleFocus = () => page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  await page.keyboard.press('ArrowDown');
  await expect(claude).toBeFocused();
  await expect(claude).toHaveAttribute('aria-selected', 'true');
  await settleFocus();
  await expect(claude).toBeFocused();
  await page.keyboard.press('Home');
  await expect(codex).toBeFocused();
  await expect(codex).toHaveAttribute('aria-selected', 'true');
  await settleFocus();
  await expect(codex).toBeFocused();
  expect(await page.evaluate(() => (window as unknown as { __railFocusTargets: string[] }).__railFocusTargets)).toEqual(['s2', 's1']);
  await claude.click();
  await expect(page.locator('[data-pane-session="s2"] .xterm-helper-textarea')).toBeFocused();
});
}

test('Shift+Enter sends a line feed and Enter still submits', async ({ page }) => {
  await openWorkbench(page);
  await page.keyboard.type('a');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.press('Enter');
  await expect.poll(() => writes(page)).toEqual(['a', '\n', '\r']);
});

test('Ctrl+V pastes text and an invalid image reports an error without sending a shortcut', async ({ page }) => {
  const input = await openWorkbench(page);
  await page.keyboard.press('Control+v');
  await page.waitForTimeout(100);
  expect(await writes(page)).not.toContain('\u0016');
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

test('Ctrl+C copies a selection instead of interrupting, and interrupts without one', async ({ page }) => {
  await openWorkbench(page);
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

test('right-clicking the terminal offers text actions only, and session actions sit one step away', async ({ page }) => {
  await openWorkbench(page);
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

test('the mouse wheel on the alternate screen never turns into arrow keys', async ({ page }) => {
  await openWorkbench(page);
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

test('a mouse-tracking CLI receives the wheel, and Shift+wheel reads normal scrollback', async ({ page }) => {
  await openWorkbench(page);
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

test('the wheel on a fullscreen TUI scrolls the CLI instead of the xterm viewport', async ({ page }) => {
  await openWorkbench(page);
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

test('the mouse wheel scrolls the native viewport when the CLI does not track the mouse', async ({ page }) => {
  await openWorkbench(page);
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

test('after a session switch a one-row wheel step survives the next TUI redraw', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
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

test('tmux-style SGR wheel reports stay with the hovered alternate-screen session', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  await toggleSplitViaStageMenu(page);
  await expect(stage.locator('[data-pane-session="s2"]')).toContainText('claude-ready');
  await page.evaluate(() => {
    const output = (window as unknown as { __output: (text: string, id: string) => void }).__output;
    for (const id of ['s1', 's2']) output(`\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[Hmux-${id}`, id);
  });
  for (const id of ['s1', 's2']) await expect(stage.locator(`[data-pane-session="${id}"]`)).toContainText(`mux-${id}`);
  // Keep keyboard focus on the other pane: mouse ownership follows the pane
  // receiving the event, even when both tmux clients request SGR tracking.
  for (const [id, other] of [['s1', 's2'], ['s2', 's1']]) {
    await stage.locator(`[data-pane-session="${other}"] .xterm-helper-textarea`).focus();
    const pane = stage.locator(`[data-pane-session="${id}"]`);
    const box = (await pane.locator('.xterm-screen').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.evaluate(() => { (window as unknown as { __writeLog: unknown[] }).__writeLog.length = 0; });
    await page.mouse.wheel(0, -400);
    await expect.poll(async () => (await writeLog(page)).some(item => item.sessionId === id && /^\x1b\[<64;\d+;\d+M$/.test(item.text))).toBe(true);
    await page.mouse.wheel(0, 400);
    await expect.poll(async () => (await writeLog(page)).some(item => item.sessionId === id && /^\x1b\[<65;\d+;\d+M$/.test(item.text))).toBe(true);
    const reports = await writeLog(page);
    expect(reports.every(item => item.sessionId === id && /^\x1b\[<6[45];\d+;\d+M$/.test(item.text))).toBe(true);
    expect((await readScroll(pane.locator('.xterm-scrollable-element'))).top).toBe(0);
  }
});

test('the terminal margin continues to deliver the wheel after a pane change', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
  await toggleSplitViaStageMenu(page);
  const pane = page.locator('[data-pane-session="s2"]');
  await expect(pane).toContainText('claude-ready');
  await page.evaluate(() => (window as unknown as { __output: (data: string, id: string) => void })
    .__output('\x1b[?1049h\x1b[?1000h\x1b[?1006hmargin-ready', 's2'));
  await expect(pane).toContainText('margin-ready');
  const viewport = pane.locator('.xterm-screen');
  await viewport.hover();
  const box = (await viewport.boundingBox())!;
  await page.mouse.move(box.x - 3, box.y + 30);
  await resetWrites(page);
  await page.mouse.wheel(0, -120);
  await expect.poll(async () => (await writeLog(page)).some(item =>
    item.sessionId === 's2' && /^\x1b\[<64;1;\d+M$/.test(item.text))).toBe(true);
});

test('mouse-tracking terminal clicks are forwarded to the CLI', async ({ page }) => {
  await openWorkbench(page);
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\u001b[?1000hclick-target'));
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('click-target');
  const screen = page.getByRole('region', { name: '当前会话' }).locator('.xterm-screen');
  const box = await screen.boundingBox();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await expect.poll(async () => (await writes(page)).some((item) => item.includes('\u001b[M'))).toBe(true);
});

test('a mouse report past column 95 keeps its raw column byte', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await openWorkbench(page);
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\u001b[?1000hwide-target'));
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('wide-target');
  const screen = page.getByRole('region', { name: '当前会话' }).locator('.xterm-screen');
  const box = await screen.boundingBox();
  await resetWrites(page);
  await page.mouse.click(box!.x + box!.width - 8, box!.y + 24);
  const bytes = () => page.evaluate(() => {
    const packets = (window as unknown as { __writeBytes: number[][] }).__writeBytes;
    return packets[packets.length - 1] ?? [];
  });
  await expect.poll(async () => (await bytes()).slice(0, 3)).toEqual([0x1b, 0x5b, 0x4d]);
  const report = await bytes();
  expect(report).toHaveLength(6);
  expect(report[4]).toBeGreaterThan(127);
});

test('OSC 52 from the CLI copies text and a query does not', freshPage('clipboard permissions'), async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openWorkbench(page);
  const encoded = await page.evaluate(() => {
    const raw = new TextEncoder().encode('复制一段');
    let binary = '';
    raw.forEach((byte) => { binary += String.fromCharCode(byte); });
    return btoa(binary);
  });
  await page.evaluate((payload) => {
    (window as unknown as { __output: (text: string) => void }).__output(`\u001b]52;c;${payload}\u0007`);
  }, encoded);
  await expect(page.getByRole('status').filter({ hasText: '已复制选中内容' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('复制一段');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\u001b]52;c;?\u0007'));
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('复制一段');
});

test('terminal cursor-position replies are forwarded through the binary input channel', async ({ page }) => {
  await openWorkbench(page);
  await resetWrites(page);
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\u001b[6n'));
  await expect.poll(async () => (await writes(page)).some((item) => /\u001b\[\d+;\d+R/.test(item))).toBe(true);
});

test('initial replay waits for the workbench to receive layout space', async ({ page }) => {
  await installWorkbenchMock(page);
  await page.setViewportSize({ width: 1360, height: 898 });
  await page.addInitScript(() => {
    Object.assign(window, { __replayOverride: btoa(Array.from({ length: 100 }, (_, index) => `history-${index}`).join('\r\n')) });
  });
  await page.goto('/');
  const collapsed = await page.addStyleTag({ content: '[data-term-theme] { height: 0 !important; max-height: 0 !important; }' });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('.xterm')).toHaveCount(1);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await page.evaluate(() => (window as unknown as { __resizes: unknown[] }).__resizes)).toEqual([]);
  await collapsed.evaluate(node => node.remove());
  await expect(page.locator('.xterm-accessibility-tree')).toContainText('history-99');
  await expect.poll(() => page.locator('.xterm-rows > div').evaluateAll(rows => rows.filter(row => row.textContent?.includes('history-')).length)).toBeGreaterThan(20);
  const grids = await page.evaluate(() => (window as unknown as { __resizes: Array<{ rows: number }> }).__resizes);
  expect(grids.length).toBeGreaterThan(0);
  expect(grids.every(grid => grid.rows > 20)).toBe(true);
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

test('a stalled replay drains the bounded recent output tail when it finally resolves', async ({ page }) => {
  await installWorkbenchMock(page);
  await page.addInitScript(() => {
    Object.assign(window, { __replayOverride: new Promise((resolve) => {
      Object.assign(window, { __releaseReplay: () => resolve({ dataBase64: btoa('old snapshot\r\n'), endOffset: 14 }) });
    }) });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('.xterm')).toHaveCount(1);
  await page.evaluate(() => {
    const harness = window as unknown as { __output: (text: string, id: string, offset: number) => void; __releaseReplay: () => void };
    let offset = 14;
    // Much larger than the 512 KiB per-session staging cap.
    for (let batch = 0; batch < 400; batch++) {
      const text = `batch-${batch} ` + 'x'.repeat(4096) + '\r\n';
      harness.__output(text, 's1', offset);
      offset += text.length;
    }
    harness.__output('latest-after-delayed-replay\r\n> ', 's1', offset);
    harness.__releaseReplay();
  });
  await expect(page.locator('.xterm-accessibility-tree')).toContainText('latest-after-delayed-replay');
  await expect.poll(() => page.locator('.xterm-accessibility-tree').innerText()).not.toContain('batch-0 ');
});

test('numbered output that overlaps the replay is written once', async ({ page }) => {
  await installWorkbenchMock(page);
  // The host replay ends at stream offset 40; a live event re-sends its last bytes.
  await page.addInitScript((encoded) => {
    Object.assign(window, { __replayOverride: { dataBase64: encoded, endOffset: 40 } });
  }, btoa('replayed-head\r\nshared-tail'));
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const tree = page.locator('.xterm-accessibility-tree').first();
  await expect(tree).toContainText('shared-tail');
  await page.evaluate(() => {
    const output = (window as unknown as { __output: (text: string, sessionId?: string, offset?: number) => void }).__output;
    output('-tail', 's1', 35); // bytes 35..39 were already replayed: only 40.. is new, which is empty here
    output('shared-tail=fresh-line', 's1', 29); // 29..39 duplicate, '=fresh-line' is new
    output('stale', 's1', 10); // entirely inside the replay
  });
  await expect(tree).toContainText('shared-tail=fresh-line');
  const text = await tree.innerText();
  expect(text.match(/shared-tail/g)?.length).toBe(1);
  expect(text).not.toContain('-tail-tail');
  expect(text).not.toContain('stale');
});

test('find opens over the terminal without resizing the PTY canvas', async ({ page }) => {
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const screen = stage.locator('.xterm-screen:visible');
  // Measure once the shell has settled (the session list docks into the sidebar after mount).
  let settled = '';
  await expect.poll(async () => {
    const box = await screen.boundingBox();
    const now = box ? `${box.width}x${box.height}` : '';
    const stable = !!now && now === settled;
    settled = now;
    return stable;
  }, { intervals: [150] }).toBe(true);
  const before = await screen.boundingBox();
  await page.keyboard.press('Control+Shift+F');
  const search = stage.getByRole('searchbox', { name: '在终端输出中查找…' });
  await expect(search).toBeFocused();
  await search.fill('codex-ready');
  await expect(stage).toContainText('1 / 1');
  const overlay = stage.getByRole('search');
  const overlayBox = await overlay.boundingBox();
  expect(overlayBox!.y + overlayBox!.height).toBeGreaterThan(before!.y);
  await expect.poll(async () => {
    const current = await screen.boundingBox();
    return current ? { width: current.width, height: current.height } : null;
  }).toEqual({ width: before!.width, height: before!.height });
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  const after = await screen.boundingBox();
  expect(after!.width).toBe(before!.width);
  expect(after!.height).toBe(before!.height);
});

test('terminal content dominates quiet, opaque find and composer surfaces', async ({ page }) => {
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const share = await stage.evaluate((element) => {
    const screen = element.querySelector('.xterm-screen');
    if (!screen) return 0;
    return screen.getBoundingClientRect().height / element.getBoundingClientRect().height;
  });
  expect(share).toBeGreaterThan(0.65);

  await openFindViaStageMenu(page);
  const findStyle = await stage.getByRole('search').evaluate((element) => {
    const style = getComputedStyle(element);
    return { backdrop: style.backdropFilter, background: style.backgroundImage };
  });
  expect(findStyle).toEqual({ backdrop: 'none', background: 'none' });
  await page.keyboard.press('Escape');

  await stage.getByRole('button', { name: '快捷输入', exact: true }).click();
  const composer = stage.getByRole('region', { name: '多行输入与提示词投递' });
  const input = composer.getByRole('textbox');
  await expect(input).toBeFocused();
  // The accent ring is the intentional focus state; the resting card itself stays flat.
  expect(await composer.locator(':scope > div').evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe('none');
  await input.evaluate((element) => element.blur());
  await expect.poll(() => composer.locator(':scope > div').evaluate((element) => getComputedStyle(element).boxShadow)).toBe('none');
  expect(await composer.evaluate((element) => getComputedStyle(element).backgroundImage)).toBe('none');
  expect(await writes(page)).toEqual([]);
});

test('the empty workbench renders the direct-chat launcher cleanly at wide and narrow widths', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __emptySessions: true }); });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  const launcher = stage.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.getByRole('button', { name: 'CLI 工具' })).toBeVisible();
  await expect(launcher.getByRole('button', { name: '工作目录 / 项目' })).toBeVisible();
  await expect(launcher.locator('[data-launcher-submit]')).toBeVisible();
  await page.setViewportSize({ width: 640, height: 760 });
  await expect(launcher.locator('[data-launcher-submit]')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('font zoom, terminal colours, and a page that never scrolls sideways', async ({ page }) => {
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const storedFont = () => page.evaluate(() => localStorage.getItem('cliora:workbench-font-size'));
  await page.keyboard.press('Control+=');
  await expect.poll(storedFont).toBe('15');
  await page.keyboard.press('Control+0');
  await expect.poll(storedFont).toBe('14');
  expect(await writes(page)).toEqual([]);

  const term = activeTerminalTheme(page);
  await expect(term).toHaveAttribute('data-term-theme', 'light');
  const appearance = await openAppearanceDialog(page);
  await appearance.getByRole('button', { name: '深色终端', exact: true }).click();
  await expect(term).toHaveAttribute('data-term-theme', 'dark');
  await page.keyboard.press('Escape');
  await expect(appearance).toHaveCount(0);

  await page.keyboard.press('Control+Shift+F');
  const find = stage.getByRole('searchbox', { name: '在终端输出中查找…' });
  await expect(find).toBeFocused();
  await find.fill('codex-ready');
  await expect(stage).toContainText('1 / 1');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\r\ncodex-ready\r\n> '));
  await expect(stage).toContainText('1 / 2');
  await page.keyboard.press('Escape');

  // An IME caret near the right edge used to scroll every ancestor and slide the window left.
  const shifted = await page.evaluate(async () => {
    const main = document.querySelector('main')!;
    main.scrollLeft = 80;
    document.documentElement.scrollLeft = 80;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return main.scrollLeft + document.documentElement.scrollLeft;
  });
  expect(shifted).toBe(0);

  // Indicator light reflects active output vs idle standby once output stops.
  const dot = page.getByRole('tab', { name: /Codex/ }).locator('[data-tone]').first();
  await expect(dot).toHaveAttribute('data-tone', 'idle');
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('streaming...'));
  await expect(dot).toHaveAttribute('data-tone', 'live');
  await expect(dot).toHaveAttribute('data-tone', 'idle', { timeout: 3000 });
});

test('long task titles, metadata, and toolbar actions keep their own space at every width', async ({ page }) => {
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const heading = stage.getByRole('heading', { level: 2 });
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\u001b]0;' + '重构终端与多会话工作流'.repeat(8) + '\u0007'));
  await expect(heading).toContainText('重构终端');
  await expect(heading).toHaveAttribute('title', /^Codex · /);
  const path = stage.getByTitle(/复制工作目录路径/);
  const toolbar = stage.getByRole('toolbar', { name: '终端操作' });
  for (const width of [1280, 900, 640]) {
    await page.setViewportSize({ width, height: 760 });
    await expect.poll(async () => {
      const titleBox = await heading.boundingBox();
      const toolbarBox = await toolbar.boundingBox();
      const pathBox = await path.boundingBox();
      const stageBox = await stage.boundingBox();
      if (!titleBox || !toolbarBox || !pathBox || !stageBox) return false;
      const titleMiddle = titleBox.y + titleBox.height / 2;
      const placeDropped = pathBox.y > titleMiddle;
      return titleBox.x + titleBox.width <= toolbarBox.x
        && toolbarBox.x + toolbarBox.width <= stageBox.x + stageBox.width
        && (placeDropped || (pathBox.x >= titleBox.x + titleBox.width - 1
          && pathBox.y + pathBox.height >= titleMiddle
          && pathBox.width >= 48
          && pathBox.x + pathBox.width <= toolbarBox.x));
    }).toBe(true);
    await expect.poll(() => toolbar.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    for (const name of ['快捷输入', '发送中断 (Ctrl+C)', '专注模式（隐藏侧栏）', '更多终端操作']) {
      await expect(toolbar.getByRole('button', { name, exact: true })).toBeVisible();
    }
    for (const folded of ['查找输出', '分屏', '切换伴随终端', '在 IDE 打开']) {
      await expect(toolbar.getByRole('button', { name: folded, exact: true })).toHaveCount(0);
    }
    await expect(stage.locator('footer')).toHaveCount(0);
  }
  expect(await heading.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
});

test('the terminal has a slim inset scrollbar and a working return-to-latest action', async ({ page }) => {
  await openWorkbench(page);
  await page.evaluate(() => {
    const lines = Array.from({ length: 200 }, (_, index) => `scrollbar-line-${index}`).join('\r\n');
    (window as unknown as { __output: (text: string) => void }).__output(lines + '\r\n');
  });
  const viewport = page.locator('.xterm-scrollable-element:visible');
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('scrollbar-line-199');
  const measure = () => viewport.evaluate((node) => {
    const bounds = node.getBoundingClientRect();
    const screen = node.closest('.xterm')!.querySelector('.xterm-screen')!.getBoundingClientRect();
    const gutter = node.offsetWidth - node.clientWidth;
    const style = getComputedStyle(node);
    return {
      hasOverflow: Number(node.closest('[data-pane-session]')?.querySelector('[role="scrollbar"]')?.getAttribute('aria-valuemax')) > 0,
      contentClear: screen.right <= bounds.right - gutter + 1,
      background: style.backgroundColor,
      nativeHidden: [...node.querySelectorAll('.scrollbar')].every(bar => getComputedStyle(bar).display === 'none'),
    };
  });
  await expect.poll(async () => {
    const metrics = await measure();
    return metrics.hasOverflow && metrics.contentClear && metrics.nativeHidden && metrics.background === 'rgb(247, 248, 250)';
  }).toBe(true);
  await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(0);
  const scrollbar = page.getByRole('scrollbar', { name: '终端滚动条', exact: true });
  await expect(scrollbar).toBeVisible();
  await expect(scrollbar).toHaveCSS('width', '14px');
  const latest = page.getByRole('button', { name: '回到最新输出', exact: true });
  const track = await scrollbar.boundingBox();
  const trackX = track!.x + 7;
  await page.mouse.move(trackX, track!.y + track!.height * 0.85);
  await page.mouse.down();
  await page.mouse.move(trackX, track!.y + track!.height * 0.45, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await readScroll(viewport)).ratio).toBeGreaterThan(0.3);
  await expect.poll(async () => (await readScroll(viewport)).ratio).toBeLessThan(0.65);
  await scrollbar.focus();
  await page.keyboard.press('Home');
  await expect.poll(async () => (await readScroll(viewport)).top).toBe(0);
  await expect(page.locator('.xterm-rows > div').first()).toContainText('codex-ready');
  await expect.poll(() => page.locator('[data-scroll-away]').count()).toBe(1);
  await expect(latest).toBeVisible();
  await page.keyboard.press('End');
  await expect(page.locator('.xterm-rows')).toContainText('scrollbar-line-199');
  await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(0);
  await expect(page.locator('[data-scroll-away]')).toHaveCount(0);
  const initialScroll = (await readScroll(viewport)).top;
  expect(initialScroll).toBeGreaterThan(0);
  const screen = await page.locator('.xterm-screen:visible').boundingBox();
  await page.mouse.move(screen!.x + screen!.width / 2, screen!.y + screen!.height / 2);
  await page.mouse.wheel(0, -1000);
  await expect.poll(async () => (await readScroll(viewport)).top).toBeLessThan(initialScroll);
  await expect(latest).toBeVisible();
  const readingPosition = (await readScroll(viewport)).top;
  const visibleReadingLine = await page.locator('.xterm-rows > div').first().textContent();
  const readingHeight = (await readScroll(viewport)).max;
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\r\nwhile-reading\r\n'));
  await expect.poll(async () => (await readScroll(viewport)).max).toBeGreaterThan(readingHeight);
  // The public virtual viewport preserves the same row after output reflow.
  await expect.poll(async () => Math.abs((await readScroll(viewport)).top - readingPosition)).toBeLessThanOrEqual(1);
  await expect(page.locator('.xterm-rows > div').first()).toHaveText(visibleReadingLine ?? '');
  await expect(latest).toBeVisible();
  await latest.click();
  await expect(page.locator('.xterm-rows')).toContainText('while-reading');
  await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(0);
});

test('a live agent footer redraw does not bounce the viewport', async ({ page }) => {
  await openWorkbench(page);
  await page.evaluate(() => {
    const lines = Array.from({ length: 50 }, (_, index) => `history-${String(index).padStart(2, '0')}`).join('\r\n');
    (window as unknown as { __output: (text: string) => void }).__output(`${lines}\r\n> `);
  });
  const viewport = page.locator('.xterm-scrollable-element:visible');
  // Output parsing and the React scrollbar update finish asynchronously.
  // remaining === 0 also describes the initial, non-scrollable terminal, so
  // wait for the history and scrollbar before taking the redraw baseline.
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('history-49');
  const scrollbar = page.getByRole('scrollbar', { name: '终端滚动条', exact: true });
  await expect(scrollbar).toBeVisible();
  await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(0);
  const result = await scrollbar.evaluate(async (scrollbar) => {
    const read = () => ({ top: Number(scrollbar.getAttribute('aria-valuenow')), max: Number(scrollbar.getAttribute('aria-valuemax')) });
    const output = (window as unknown as { __output: (text: string) => void }).__output;
    let dips = 0;
    let previous = read().top;
    for (let index = 0; index < 16; index += 1) {
      output(`\u001b7\u001b[2;1Hagent ${index} running · 3m ${String(index).padStart(2, '0')}s · 56.0k\u001b8`);
      output(`\rfooter ${String(index).padStart(2, '0')}`);
      output(`\nexplore-${index}\r\n> `);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const top = read().top;
      if (top + 1 < previous) dips += 1;
      previous = top;
    }
    return { dips, remaining: read().max - read().top };
  });
  expect(result.dips).toBe(0);
  expect(result.remaining).toBeLessThan(3);
});

test('terminal URLs require Ctrl+left click and preserve their complete target', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openWorkbench(page);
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

test('a link hint stays up while a TUI keeps redrawing the line under a still pointer', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openWorkbench(page);
  const path = '/Users/fixture/github/project/docs/sakullla-workflow/2026-10-31-git-gui管理工具';
  const draw = (stamp: string) => page.evaluate(({ path, stamp }) => (window as unknown as { __output: (text: string) => void }).__output(`\x1b[2;1H\x1b[2K❯ /using-workflow ${path}   ${stamp}`), { path, stamp });
  await draw('11:46:00');
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('using-workflow');
  const point = await pointForTerminalText(page, 'sakullla-workflow');
  await page.mouse.move(point.x, point.y);
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toBeVisible();
  // Record every hide and every change of the shown target while the row is redrawn under a still pointer.
  await page.evaluate(() => {
    const hint = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    const state = { hides: 0, texts: new Set<string>() };
    Object.assign(window, { __hintState: state });
    new MutationObserver(() => { if (hint.hidden) state.hides++; state.texts.add(hint.querySelector('code')?.textContent ?? ''); }).observe(hint, { attributes: true, attributeFilter: ['hidden'], subtree: true, childList: true, characterData: true });
  });
  // Twelve redraws ~100 ms apart, each painted in two pieces, as a CLI status line does.
  const maxGap = await page.evaluate((path) => new Promise<number>((resolve) => {
    const output = (window as unknown as { __output: (text: string) => void }).__output;
    let index = 0;
    let gap = 0;
    const frame = () => {
      if (++index > 12) { resolve(gap); return; }
      output(`\x1b[2;1H\x1b[2K❯ /using-workflow ${path.slice(0, 24)}`);
      const half = performance.now();
      setTimeout(() => { gap = Math.max(gap, performance.now() - half); output(`${path.slice(24)}   11:46:${String(index).padStart(2, '0')}`); setTimeout(frame, 60); }, 40);
    };
    frame();
  }), path);
  await page.waitForTimeout(300);
  const seen = await page.evaluate(() => { const state = (window as unknown as { __hintState: { hides: number; texts: Set<string> } }).__hintState; return { hides: state.hides, texts: [...state.texts].filter(Boolean) }; });
  // A starved browser can hold a half-painted row longer than any grace period; only judge runs that kept the CLI's pace.
  expect(seen.texts.every((text) => text === path)).toBe(true);
  if (maxGap < 150) {
    expect(seen.hides).toBe(0);
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(path);
  }
  // Moving off the link still hides it, and a redraw that removes the link hides it too.
  await page.mouse.move(point.x, point.y + 200);
  await expect(tooltip).toBeHidden();
  await page.mouse.move(point.x, point.y);
  await expect(tooltip).toBeVisible();
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\x1b[2;1H\x1b[2Kplain text only'));
  await expect(tooltip).toBeHidden();
});

test('a wrapped terminal URL opens in full and its hint is cleaned up with the session', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await page.setViewportSize({ width: 720, height: 760 });
  await openWorkbench(page);
  const url = 'https://example.test/docs/' + 'segment/'.repeat(28) + '?q=1#result';
  await page.evaluate((url) => (window as unknown as { __output: (text: string) => void }).__output(`\r\n${url}\r\n`), url);
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('q=1');
  const point = await pointForTerminalText(page, url.slice(-12), true);
  await page.mouse.move(point.x, point.y);
  await expect(page.getByRole('tooltip')).toContainText(url);
  await page.keyboard.down('Control');
  await page.mouse.click(point.x, point.y);
  await page.keyboard.up('Control');
  await expect.poll(() => openedUrls(page)).toEqual([url]);

  await page.mouse.move(8, 8);
  await page.mouse.move(point.x + 24, point.y);
  await page.mouse.move(point.x, point.y);
  await expect(page.getByRole('tooltip')).toBeVisible();
  await page.locator('[data-narrow-session-trigger]').click();
  await page.getByRole('tab', { name: /Claude Code/ }).click();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.locator('[data-narrow-session-trigger]').click();
  await page.getByRole('tab', { name: /Codex/ }).click();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
});

test('terminal paths use modifier clicks, the owning session and its latest cwd without hover IPC', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await page.setViewportSize({ width: 1360, height: 898 });
  await openWorkbench(page);
  const requests = () => page.evaluate(() => (window as unknown as { __pathOpens: Array<{ sessionId: string; path: string; cwd: string }> }).__pathOpens);
  const paths = ['src/features/app.tsx:42:3', '../README.md', 'C:\\work\\文档.txt', '/tmp/result.txt'];
  await page.evaluate(paths => (window as unknown as { __output: (text: string) => void }).__output(`\r\n${paths.map(path => `中文 🐱 (${path}).`).join('\r\n')}\r\n`), paths);
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('/tmp/result.txt');
  const point = await pointForTerminalText(page, paths[0]);
  await page.mouse.move(point.x, point.y);
  await expect(page.getByRole('tooltip')).toContainText(paths[0]);
  await page.mouse.click(point.x, point.y);
  expect(await requests()).toEqual([]);
  await page.keyboard.down('Control');
  await page.mouse.click(point.x, point.y, { button: 'middle' });
  await page.keyboard.up('Control');
  expect(await requests()).toEqual([]);
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\x1b]7;file:///C:/changed%20cwd\x07'));
  await expect(page.getByRole('region', { name: '当前会话' })).toContainText('C:\\changed cwd');
  for (const path of paths) {
    const point = await pointForTerminalText(page, path);
    await page.keyboard.down('Control');
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up('Control');
  }
  await expect.poll(requests).toEqual(paths.map(path => ({ sessionId: 's1', path, cwd: 'C:\\changed cwd' })));
  expect(await openedUrls(page)).toEqual([]);
  await page.getByRole('tab', { name: /Claude Code/ }).click();
  await page.evaluate(() => (window as unknown as { __output: (text: string, id: string) => void }).__output('\r\n./second.txt\r\n', 's2'));
  const second = await pointForTerminalText(page, './second.txt');
  await page.keyboard.down('Control');
  await page.mouse.click(second.x, second.y);
  await page.keyboard.up('Control');
  await expect.poll(async () => (await requests()).at(-1)).toEqual({ sessionId: 's2', path: './second.txt', cwd: 'D:/a-long-project-directory/for-the-second-session' });
});

test('wrapped paths, quoted spaces and OSC file links open intact and surface missing files', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 720 });
  await openWorkbench(page);
  await page.locator('.theme-cycle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const path = './src/' + 'segment/'.repeat(12) + '中文文件.ts:18';
  const quoted = 'C:\\work space\\中文 file.txt';
  const uri = 'file:///C:/work/a%20b.txt';
  await page.evaluate(({ path, quoted, uri }) => (window as unknown as { __output: (text: string) => void }).__output(`\r\n${path}\r\n"${quoted}"\r\n\x1b]8;;${uri}\x1b\\本地文件\x1b]8;;\x1b\\\r\n`), { path, quoted, uri });
  const requests = () => page.evaluate(() => (window as unknown as { __pathOpens: Array<{ path: string }> }).__pathOpens.map(item => item.path));
  for (const [label, expected] of [['中文文件.ts:18', path], [quoted, quoted], ['本地文件', uri]]) {
    const point = await pointForTerminalText(page, label);
    await page.mouse.move(point.x, point.y);
    await expect(page.getByRole('tooltip')).toContainText(expected);
    await page.keyboard.down('Control');
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up('Control');
  }
  await expect.poll(requests).toEqual([path, quoted, uri]);
  await page.evaluate(() => { Object.assign(window, { __failPathOpen: true }); });
  const point = await pointForTerminalText(page, quoted);
  await page.mouse.move(point.x, point.y);
  await expect(page.getByRole('tooltip')).toContainText(quoted);
  await page.keyboard.down('Control');
  await page.mouse.click(point.x, point.y);
  await page.keyboard.up('Control');
  await expect(page.getByRole('alert')).toContainText('文件或文件夹不存在');
});

test('the terminal opens only the parenthesized path before Chinese prose', async ({ page }) => {
  await openWorkbench(page);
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

test('a wide character wrapped at the last column keeps the file path whole', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 720 });
  await openWorkbench(page);
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output(`\r\n${'x'.repeat(240)}\r\n`));
  const columnCount = () => page.evaluate(() => {
    const rows = [...document.querySelectorAll<HTMLElement>('.xterm-rows > div')].filter((row) => row.getClientRects().length);
    return Math.max(0, ...rows.map((row) => (row.textContent ?? '').match(/x+/)?.[0].length ?? 0));
  });
  await expect.poll(columnCount).toBeGreaterThan(24);
  const cols = await columnCount();
  const prefix = '/C:/work/docs/';
  const beforeWidth = 2 + prefix.length;
  expect(cols).toBeGreaterThan(beforeWidth + 1);
  const path = `${prefix}${'a'.repeat(cols - 1 - beforeWidth)}通用工作流运行时约束与性能优化.md`;
  await page.evaluate((path) => (window as unknown as { __output: (text: string) => void }).__output(`\r\n（${path}）。\r\n`), path);
  await expect.poll(() => page.evaluate((prefix) => {
    const rows = [...document.querySelectorAll<HTMLElement>('.xterm-rows > div')].filter((row) => row.getClientRects().length);
    const index = rows.findIndex((row) => (row.textContent ?? '').includes(prefix));
    const first = rows[index]?.textContent ?? '';
    const next = (rows[index + 1]?.textContent ?? '').replace(/\s/g, '');
    return index >= 0 && !first.includes('通') && next.startsWith('通');
  }, prefix)).toBe(true);
  const requests = () => page.evaluate(() => (window as unknown as { __pathOpens: Array<{ path: string }> }).__pathOpens.map(item => item.path));
  for (const label of [prefix, '优化.md']) {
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

test('a path split by a TUI row wrap opens whole from either painted row', async ({ page }) => {
  await openWorkbench(page);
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

test('long output does not probe files and overlong logical lines keep the terminal responsive', async ({ page }) => {
  await openWorkbench(page);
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

test('a redrawn terminal line uses the new path instead of a cached target', async ({ page }) => {
  await openWorkbench(page);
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

test('OSC 8 links reveal their destination and report browser failures', async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  await openWorkbench(page);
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

test('terminal link hint stays within a narrow dark viewport', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 720 });
  await openWorkbench(page);
  await page.locator('.theme-cycle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(activeTerminalTheme(page)).toHaveAttribute('data-term-theme', 'dark');
  const url = 'https://example.test/releases/v0.4.52';
  const marker = 'https://';
  // Column count follows the font and the rail. A fixed 60-column pad splits the marker when the row is narrower.
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output(`\r\n${'x'.repeat(240)}\r\n`));
  await expect.poll(() => page.evaluate(() => {
    const rows = [...document.querySelectorAll<HTMLElement>('.xterm-rows > div')].filter((row) => row.getClientRects().length);
    return Math.max(0, ...rows.map((row) => (row.textContent ?? '').match(/x+/)?.[0].length ?? 0));
  })).toBeGreaterThan(24);
  const cols = await page.evaluate(() => {
    const rows = [...document.querySelectorAll<HTMLElement>('.xterm-rows > div')].filter((row) => row.getClientRects().length);
    return Math.max(0, ...rows.map((row) => (row.textContent ?? '').match(/x+/)?.[0].length ?? 0));
  });
  const lead = cols - marker.length;
  expect((lead + 0.5) / cols).toBeGreaterThan(0.7);
  await page.evaluate(({ lead, url }) => (window as unknown as { __output: (text: string) => void }).__output(`\r\n${'y'.repeat(lead)}${url}\r\n`), { lead, url });
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText(url);
  const point = await pointForTerminalText(page, marker);
  const screen = await page.locator('.xterm-screen:visible').boundingBox();
  expect(point.x).toBeGreaterThan(screen!.x + screen!.width * 0.7);
  await page.mouse.move(point.x, point.y);
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText(url);
  await page.keyboard.down('Control');
  await expect(page.locator('.xterm-cursor-pointer')).toHaveCount(1);
  const bounds = await tooltip.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.y).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(640);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(720);
  await page.keyboard.up('Control');
  await expect(page.locator('.xterm-cursor-pointer')).toHaveCount(0);
});

test('split view shows two sessions side by side and keyboard input follows the focused pane', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  await toggleSplitViaStageMenu(page);
  const codexPane = stage.locator('[data-pane-session="s1"]');
  const claudePane = stage.locator('[data-pane-session="s2"]');
  await expect(codexPane).toBeVisible();
  await expect(claudePane).toBeVisible();
  await expect(codexPane).toContainText('codex-ready');
  await expect(claudePane).toContainText('claude-ready');
  const left = (await codexPane.boundingBox())!;
  const right = (await claudePane.boundingBox())!;
  expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
  expect(Math.abs(right.width - left.width)).toBeLessThan(4);
  await expect(codexPane).toHaveAttribute('data-focused', 'true');

  // Clicking the other pane moves focus there without swapping the layout.
  await claudePane.locator('.xterm-screen').click();
  await expect(page.getByRole('tab', { name: /Claude Code/ })).toHaveAttribute('aria-selected', 'true');
  await expect(stage.getByRole('heading', { level: 2 })).toHaveText('Claude Code');
  await expect(claudePane).toHaveAttribute('data-focused', 'true');
  expect((await claudePane.boundingBox())!.x).toBe(right.x);
  await resetWrites(page);
  await page.keyboard.type('x');
  await expect.poll(() => writeLog(page)).toEqual([{ sessionId: 's2', text: 'x' }]);

  // The rail marks both on-screen sessions; Ctrl+Shift+D leaves split view.
  await expect(page.getByRole('tab', { name: /Codex/ })).toContainText('1');
  await page.keyboard.press('Control+Shift+D');
  await expect(stage.locator('[data-split="true"]')).toHaveCount(0);
  await expect(codexPane).toBeHidden();
  await expect(claudePane).toBeVisible();
  expect((await writeLog(page)).map((item) => item.text)).toEqual(['x']);

  // Closing a pane keeps the other session on screen.
  await page.keyboard.press('Control+Shift+D');
  await expect(codexPane).toBeVisible();
  await stage.getByRole('button', { name: '关闭 Claude Code 分屏', exact: true }).click();
  await expect(stage.locator('[data-split="true"]')).toHaveCount(0);
  await expect(codexPane).toBeVisible();
  await expect(claudePane).toBeHidden();
  await expect(page.getByRole('tab', { name: /Codex/ })).toHaveAttribute('aria-selected', 'true');
});

test('Ctrl+Tab cycles sessions and background output marks a card unread', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
  const codex = page.getByRole('tab', { name: /Codex/ });
  const claude = page.getByRole('tab', { name: /Claude Code/ });
  await page.evaluate(() => (window as unknown as { __output: (text: string, id: string) => void }).__output('background work\r\n', 's2'));
  await expect(claude.getByLabel('有新输出')).toBeVisible();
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

test('switching back to a session does not resend its unchanged grid', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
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

test('hidden live terminals answer cursor queries without accepting keyboard input', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
  await page.getByRole('tab', { name: /Claude Code/ }).click();
  await resetWrites(page);
  await page.evaluate(() => (window as unknown as { __output: (text: string, id: string) => void }).__output('\x1b[6n', 's1'));
  await expect.poll(() => page.evaluate(() => (window as unknown as { __writeLog: Array<{ sessionId: string; text: string }> }).__writeLog.filter(item => item.sessionId === 's1').map(item => item.text))).toContainEqual(expect.stringMatching(/^\x1b\[\d+;\d+R$/));
  await expect(page.locator('[data-pane-session="s1"] textarea')).toBeDisabled();
  await expect(page.locator('[data-pane-session="s2"] textarea')).toBeEnabled();
});

test('switching sessions preserves a reading position while background output keeps arriving', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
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

test('a hidden pane parses heavy output and answers DSR/DA without redrawing rows, then draws it once revealed', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
  const output = (text: string) => page.evaluate(value => (window as unknown as { __output: (text: string, id: string) => void }).__output(value, 's1'), text);
  const pane = page.locator('[data-pane-session="s1"]');
  const rows = pane.locator('.xterm-rows');
  const viewport = pane.locator('.xterm-scrollable-element');
  await output('before-hide\r\n');
  await expect(rows).toContainText('before-hide');
  const s1Resizes = () => page.evaluate(() => (window as unknown as { __resizes: Array<{ sessionId: string }> }).__resizes.filter(item => item.sessionId === 's1').length);
  const resizes = await s1Resizes();
  await page.getByRole('tab', { name: /Claude Code/ }).click();
  await expect(pane).toBeHidden();
  // Two frames let xterm's visibility observer report the hidden pane before output arrives.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const hiddenRows = await rows.evaluate(node => node.textContent);
  await page.evaluate(() => { (window as unknown as { __writeLog: unknown[] }).__writeLog.length = 0; });
  await output(Array.from({ length: 1200 }, (_, index) => `hidden-row-${index}`).join('\r\n') + '\r\n\x1b[6n\x1b[c');
  await expect.poll(async () => (await writeLog(page)).filter(entry => entry.sessionId === 's1').map(entry => entry.text).join('')).toMatch(/\x1b\[\d+;\d+R[\s\S]*\x1b\[\?[\d;]+c/);
  // Each scrolled line used to queue a full redraw of the display:none rows.
  expect(await rows.evaluate(node => node.textContent)).toBe(hiddenRows);
  await page.getByRole('tab', { name: /Codex/ }).click();
  await expect(pane).toBeVisible();
  await expect(rows).toContainText('hidden-row-1199');
  await expect(rows).not.toContainText('before-hide');
  await expect(rows.locator('.xterm-cursor')).toHaveCount(1);
  await expect.poll(async () => (await readScroll(viewport)).remaining).toBe(0);
  await expect.poll(async () => (await readScroll(viewport)).max).toBeGreaterThan(1000);
  // The PTY keeps its grid across the hide and reveal.
  expect(await s1Resizes()).toBe(resizes);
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

test('restored sessions come back in the rail order they had before the restart', async ({ page }) => {
  await page.addInitScript(() => {
    // Before the restart Claude Code sat above Codex; the restore hands both new ids, and the
    // list already contains them (in launch order) before the report arrives.
    const reloaded = !!sessionStorage.getItem('seeded');
    // After a plain reload the sessions are still live, so there is nothing left to restore.
    Object.assign(window, { __twoSessions: true, __restoreReport: { restored: reloaded ? {} : { 'old-codex': 's1', 'old-claude': 's2' }, failures: [] } });
    if (!reloaded) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('cliora:workbench-rail-arrange', JSON.stringify({ pinned: [], order: ['old-claude', 'old-codex', 's1', 's2'] }));
    }
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const tabs = page.getByRole('tablist', { name: '会话列表' }).getByRole('tab');
  await expect(tabs).toHaveCount(2);
  await expect(tabs.first()).toHaveText(/Claude Code/);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-rail-arrange')!).order)).toEqual(['s2', 's1']);
  // A session that was never moved by hand is ranked too, so the next restart keeps it in place.
  await page.reload();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(tabs.first()).toHaveText(/Claude Code/);
});

test('unresolved restoration stays visible and can be dismissed explicitly', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, {
    __savedRestores: [{ id: 'missing', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', startedAt: 1, stoppedAt: 2, nativeId: null, accountId: null, contextId: null }],
    __restoreReport: { restored: {}, failures: [{ session: { id: 'missing', toolId: 'codex', directory: 'C:/work' }, detail: '原会话不存在' }] },
    // Retrying the row fails again, and only this record is retried.
    __restoreOneFailure: { detail: '原会话不存在', candidates: [] },
  }));
  await openWorkbench(page);
  await expect(page.getByText('原会话不存在', { exact: false })).toBeVisible();
  const retry = page.getByRole('button', { name: '重试恢复', exact: true });
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __restoreOne: Array<{ sessionId: string; nativeId: string | null }> }).__restoreOne ?? [])).toEqual([{ sessionId: 'missing', nativeId: null }]);
  // The batch is not replayed: a single record retries on its own.
  expect(await page.evaluate(() => (window as unknown as { __restoreCalls: number }).__restoreCalls)).toBe(1);
  await expect(page.getByText('原会话不存在', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '不再恢复', exact: true }).click();
  await expect(page.getByRole('button', { name: '不再恢复', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __forgottenRestore: string }).__forgottenRestore)).toBe('missing');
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
async function openRestoreQueue(page: Page) {
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByLabel('待恢复的会话')).toBeVisible();
}

test('saved records show as pending rows before their sessions are restored', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, {
    __emptySessions: true,
    __savedRestores: [
      { id: 'old-codex', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', startedAt: 1, stoppedAt: 2, nativeId: null, accountId: null, contextId: null },
      { id: 'old-claude', toolId: 'claude_code', projectId: null, directory: 'D:/a-very-long-project-directory-name/that/keeps/going/past/the/restore/row/width', mode: 'normal', startedAt: 3, stoppedAt: 4, nativeId: null, accountId: null, contextId: null },
    ],
    // Nothing is restored yet: one record reports its stage and the batch keeps waiting.
    __restoreScript: [
      { event: { savedSessionId: 'old-claude', stage: 'discovering' }, hold: true },
      { event: { savedSessionId: 'old-codex', stage: 'restored', session: { id: 'codex-back', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() } } },
    ],
  }));
  await installWorkbenchMock(page);
  await page.setViewportSize({ width: 640, height: 720 });
  await openRestoreQueue(page);
  // A workbench with saved records is not the empty workbench.
  await expect(page.getByText('还没有进行中的会话')).toHaveCount(0);
  await expect(page.locator('[data-restore-row]')).toHaveCount(2);
  await expect(page.locator('[data-restore-row="old-claude"]')).toContainText('正在查找原会话…');
  await expect(page.locator('[data-restore-row="old-codex"]')).toContainText('等待恢复');
  await expect(page.getByRole('button', { name: '新建会话', exact: true }).first()).toBeVisible();
  // A long directory stays inside the row instead of widening the page.
  const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  expect(overflow.scroll).toBeLessThanOrEqual(overflow.client);
  // The finished record replaces its row; the other record keeps its own row.
  await page.evaluate(() => (window as unknown as { __restoreRelease: () => void }).__restoreRelease());
  await expect(page.locator('[data-restore-row="old-codex"]')).toHaveCount(0);
  await expect(page.locator('[data-restore-row]')).toHaveCount(1);
  await expect(page.locator('[data-pane-session="codex-back"]')).toBeVisible();
  await page.locator('[data-narrow-session-trigger]').click();
  await expect(page.locator('[data-session-id="codex-back"]')).toBeVisible();
  await page.keyboard.press('Escape');
});

test('a slow saved record does not block the ones that are already usable', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, {
    __emptySessions: true,
    __savedRestores: [
      { id: 'fast', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', startedAt: 1, stoppedAt: 2, nativeId: null, accountId: null, contextId: null },
      { id: 'slow', toolId: 'claude_code', projectId: null, directory: 'D:/slow', mode: 'normal', startedAt: 3, stoppedAt: 4, nativeId: null, accountId: null, contextId: null },
      { id: 'broken', toolId: 'codex', projectId: null, directory: 'C:/gone', mode: 'normal', startedAt: 5, stoppedAt: 6, nativeId: null, accountId: null, contextId: null },
    ],
    __restoreScript: [
      { event: { savedSessionId: 'broken', stage: 'failed', detail: '原会话已被删除' } },
      { event: { savedSessionId: 'fast', stage: 'restored', session: { id: 'fast-1', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() } } },
      { event: { savedSessionId: 'slow', stage: 'starting' }, hold: true },
      { event: { savedSessionId: 'slow', stage: 'restored', session: { id: 'slow-1', toolId: 'claude_code', projectId: null, directory: 'D:/slow', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() } } },
    ],
    __restoreOneFailure: { detail: '原会话已被删除', candidates: [] },
  }));
  await installWorkbenchMock(page);
  await openRestoreQueue(page);
  // The ready record is a session while the slow one is still starting.
  await expect(page.locator('[data-session-id="fast-1"]')).toBeVisible();
  await expect(page.locator('[data-restore-row="fast"]')).toHaveCount(0);
  await expect(page.locator('[data-restore-row="slow"]')).toContainText('正在启动会话…');
  await expect(page.locator('[data-restore-row="broken"]')).toContainText('原会话已被删除');
  // Only the failed record offers a retry, and it retries that record alone.
  await expect(page.locator('[data-restore-row="fast"]').getByRole('button', { name: '重试恢复', exact: true })).toHaveCount(0);
  await page.locator('[data-restore-row="broken"]').getByRole('button', { name: '重试恢复', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __restoreOne: Array<{ sessionId: string }> }).__restoreOne.map((item) => item.sessionId))).toEqual(['broken']);
  await page.evaluate(() => (window as unknown as { __restoreRelease: () => void }).__restoreRelease());
  await expect(page.locator('[data-session-id="slow-1"]')).toBeVisible();
  await expect(page.locator('[data-restore-row]')).toHaveCount(1);
  expect(await page.evaluate(() => (window as unknown as { __restoreCalls: number }).__restoreCalls)).toBe(1);
});

test('failed restore rows can be dismissed together while a waiting row stays', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, {
    __emptySessions: true,
    __savedRestores: [
      { id: 'gone-a', toolId: 'codex', projectId: null, directory: 'C:/gone-a', mode: 'normal', startedAt: 1, stoppedAt: 2, nativeId: null, accountId: null, contextId: null },
      { id: 'gone-b', toolId: 'codex', projectId: null, directory: 'C:/gone-b', mode: 'normal', startedAt: 3, stoppedAt: 4, nativeId: null, accountId: null, contextId: null },
      { id: 'waiting', toolId: 'claude_code', projectId: null, directory: 'D:/slow', mode: 'normal', startedAt: 5, stoppedAt: 6, nativeId: null, accountId: null, contextId: null },
    ],
    __restoreScript: [
      { event: { savedSessionId: 'gone-a', stage: 'failed', detail: '原会话已被删除' } },
      { event: { savedSessionId: 'gone-b', stage: 'failed', detail: '原会话已被删除' } },
      { event: { savedSessionId: 'waiting', stage: 'starting' }, hold: true },
    ],
  }));
  await installWorkbenchMock(page);
  await openRestoreQueue(page);
  const queue = page.getByLabel('待恢复的会话');
  await expect(page.locator('[data-restore-row][data-stage="failed"]')).toHaveCount(2);
  await queue.getByRole('button', { name: '全部不再恢复（2 项失败）' }).click();
  await expect(page.locator('[data-restore-row]')).toHaveCount(1);
  await expect(page.locator('[data-restore-row="waiting"]')).toContainText('正在启动会话…');
  // With one failure or none left, the bulk action is gone again.
  await expect(queue.getByRole('button', { name: /全部不再恢复/ })).toHaveCount(0);
});

test('a saved record for a session that is already running never becomes a pending row', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, {
    // The default mock already has s1 running in C:/work. One record carries that session id
    // (a launch writes the record with the session's own id); the other was written for the same
    // terminal a moment earlier under another id.
    __savedRestores: [
      { id: 's1', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', startedAt: Date.now(), stoppedAt: null, nativeId: null, accountId: null, contextId: null },
      { id: 'record-for-s1', toolId: 'codex', projectId: null, directory: 'C:\\work\\', mode: 'normal', startedAt: Date.now(), stoppedAt: null, nativeId: null, accountId: null, contextId: null },
    ],
  }));
  await openWorkbench(page);
  // The record was read (so this is the live filter, not a skipped read) but nothing is pending.
  await expect.poll(() => page.evaluate(() => (window as unknown as { __restoreListCalls?: number }).__restoreListCalls ?? 0)).toBe(1);
  await expect(page.locator('[data-restore-row]')).toHaveCount(0);
  await expect(page.getByRole('group', { name: '待恢复的会话' })).toHaveCount(0);
  // Nothing to restore means the batch is not replayed at all.
  expect(await page.evaluate(() => (window as unknown as { __restoreCalls?: number }).__restoreCalls ?? 0)).toBe(0);
  // The live session itself is still there.
  await expect(page.locator('[data-session-id="s1"]')).toBeVisible();
});

test('a pending row disappears once its session shows up', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, {
    __savedRestores: [{ id: 'ghost', toolId: 'codex', projectId: null, directory: 'C:/ghost', mode: 'normal', startedAt: 1, stoppedAt: 2, nativeId: null, accountId: null, contextId: null }],
    // The batch never answers: the row would otherwise wait forever.
    __restoreScript: [{ hold: true }],
  }));
  await openWorkbench(page);
  await expect(page.locator('[data-restore-row="ghost"]')).toHaveCount(1);
  // Another launch creates that session (same id, as the store writes it).
  await page.evaluate(() => (window as unknown as { __addSession: (session: Record<string, unknown>) => void }).__addSession({
    id: 'ghost', toolId: 'codex', projectId: null, directory: 'C:/ghost', mode: 'normal', running: true, exitCode: null, startedAt: Date.now(),
  }));
  // Coming back re-reads the list; the row is healed instead of staying forever.
  const navigation = page.getByRole('navigation', { name: '页面' });
  await navigation.getByRole('button', { name: '首页', exact: true }).click();
  await navigation.getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[data-session-id="ghost"]')).toBeVisible();
  await expect(page.locator('[data-restore-row="ghost"]')).toHaveCount(0);
  await expect(page.getByRole('group', { name: '待恢复的会话' })).toHaveCount(0);
});

test('a waiting row can be forgotten from the keyboard', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, {
    __savedRestores: [{ id: 'waiting', toolId: 'codex', projectId: null, directory: 'C:/waiting', mode: 'normal', startedAt: 1, stoppedAt: 2, nativeId: null, accountId: null, contextId: null }],
    // No stage ever arrives for this record.
    __restoreScript: [{ hold: true }],
  }));
  await openWorkbench(page);
  const row = page.locator('[data-restore-row="waiting"]');
  await expect(row).toContainText('等待恢复');
  // A row that never progresses still offers its own exit, reachable with the keyboard.
  const dismiss = row.getByRole('button', { name: '不再恢复' });
  await dismiss.focus();
  await expect(dismiss).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(row).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __forgottenRestore: string }).__forgottenRestore)).toBe('waiting');
});

/** More saved records than fit: the queue must scroll, not clip, at any window size. */
const manySavedRecords = (count: number) => Array.from({ length: count }, (_, index) => ({
  id: 'saved-' + (index + 1),
  toolId: 'codex',
  projectId: null,
  directory: 'C:/projects/workspace-' + (index + 1),
  mode: 'normal',
  startedAt: 1,
  stoppedAt: 2,
  nativeId: null,
  accountId: null,
  contextId: null,
}));

async function openManyRecordQueue(page: Page, count: number) {
  await page.addInitScript((records) => {
    Object.assign(window, {
      __emptySessions: true,
      __savedRestores: records,
      // Every record already failed, so even the last row carries its own retry.
      __restoreScript: records.map((item: { id: string }) => ({ event: { savedSessionId: item.id, stage: 'failed', detail: '原会话已被删除' } })),
      __restoreOneFailure: { detail: '原会话已被删除', candidates: [] },
    });
  }, manySavedRecords(count));
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const queue = page.getByRole('group', { name: '待恢复的会话' });
  await expect(queue).toBeVisible();
  await expect(page.locator('[data-restore-row]')).toHaveCount(count);
  await expect(page.locator('[data-restore-row][data-stage="failed"]')).toHaveCount(count);
  const retries = queue.getByRole('button', { name: '重试恢复', exact: true });
  await expect(retries).toHaveCount(count);
  await expect.poll(() => retries.evaluateAll(buttons => buttons.every(button => !(button as HTMLButtonElement).disabled))).toBe(true);
  // The rows can be ready while the page still gives the stage and its parent
  // zero height. Wait for allocated, stable geometry before testing containment.
  // Do not wait for containment itself: a stable overflowing queue must fail.
  const layout = await queue.evaluate(async (node) => {
    const stage = node.closest('section')!;
    const parent = stage.parentElement!;
    const read = () => [stage, parent, node].map(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    });
    let previous = '';
    let stableFrames = 0;
    let rects = read();
    const deadline = performance.now() + 5000;
    for (let frame = 0; frame < 120 && performance.now() < deadline; frame++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      rects = read();
      const key = JSON.stringify(rects);
      const allocated = rects.slice(0, 2).every(rect => rect.width > 0 && rect.height > 0);
      stableFrames = allocated && key === previous ? stableFrames + 1 : 0;
      previous = key;
      if (stableFrames >= 3) return { rects, frame, stableFrames };
    }
    throw new Error(`Restore queue layout did not settle: ${JSON.stringify(rects)}`);
  });
  await test.info().attach('restore-queue-ready-layout', { body: JSON.stringify(layout), contentType: 'application/json' });
  return queue;
}

for (const tier of [{ width: 640, height: 720, count: 10 }]) {
  test('every saved record stays reachable when the queue is taller than the stage (' + tier.width + 'x' + tier.height + ')', async ({ page }) => {
    await page.setViewportSize({ width: tier.width, height: tier.height });
    await openManyRecordQueue(page, tier.count);
    const measure = await page.evaluate(() => {
      const node = document.querySelector('[data-restore-queue]') as HTMLElement;
      const rows = [...document.querySelectorAll('[data-restore-row]')];
      const queueRect = node.getBoundingClientRect();
      const stageRect = node.closest('section')!.getBoundingClientRect();
      const hiddenBeforeScroll = rows.filter((row) => row.getBoundingClientRect().bottom > queueRect.bottom + 1).length;
      // The container itself must stay inside the stage; its content scrolls, it is not clipped.
      const insideStage = queueRect.bottom <= stageRect.bottom + 1 && queueRect.top >= stageRect.top - 1;
      node.scrollTop = node.scrollHeight;
      const lastRect = rows.at(-1)!.getBoundingClientRect();
      const scrolledRect = node.getBoundingClientRect();
      const lastRowVisibleAtEnd = lastRect.bottom <= scrolledRect.bottom + 1 && lastRect.top >= scrolledRect.top - 1;
      const reachedEnd = node.scrollTop > 0;
      node.scrollTop = 0;
      return {
        scrolls: node.scrollHeight > node.clientHeight + 1,
        scrollRange: node.scrollHeight - node.clientHeight,
        focusable: node.tabIndex >= 0,
        insideStage,
        hiddenBeforeScroll,
        reachedEnd,
        lastRowVisibleAtEnd,
        queueHeight: Math.round(queueRect.height),
        stageHeight: Math.round(stageRect.height),
      };
    });
    // The queue keeps its box inside the stage and scrolls its own content: no row is cut off.
    expect(measure.insideStage).toBe(true);
    expect(measure.scrolls).toBe(true);
    expect(measure.focusable).toBe(true);
    expect(measure.hiddenBeforeScroll).toBeGreaterThan(0);
    expect(measure.reachedEnd).toBe(true);
    expect(measure.lastRowVisibleAtEnd).toBe(true);
    console.log('restore queue reachability', { viewport: tier.width + 'x' + tier.height, records: tier.count, ...measure });
    // Every row, including the last one, can be scrolled fully into the queue's view.
    for (let index = 1; index <= tier.count; index += 1) {
      const row = page.locator('[data-restore-row="saved-' + index + '"]');
      await row.scrollIntoViewIfNeeded();
      expect(await row.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        const queueRect = node.closest('[data-restore-queue]')!.getBoundingClientRect();
        return rect.top >= queueRect.top - 1 && rect.bottom <= queueRect.bottom + 1;
      })).toBe(true);
    }
    // Keyboard: Tab reaches the last row's retry inside the scrolled view, and Enter runs it.
    await page.getByRole('group', { name: '待恢复的会话' }).focus();
    let reached = false;
    for (let step = 0; step < tier.count * 3 + 8; step += 1) {
      await page.keyboard.press('Tab');
      const focused = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        const row = active?.closest('[data-restore-row]');
        const queue = document.querySelector('[data-restore-queue]') as HTMLElement | null;
        if (!active || !row || !queue || !active.textContent) return null;
        const rect = active.getBoundingClientRect();
        const queueRect = queue.getBoundingClientRect();
        return {
          row: row.getAttribute('data-restore-row'),
          label: active.textContent.trim(),
          inView: rect.top >= queueRect.top - 1 && rect.bottom <= queueRect.bottom + 1,
        };
      });
      if (!focused) continue;
      if (focused.row === 'saved-' + tier.count && focused.label === '重试恢复') {
        // Focusing the button scrolled it into view: the keyboard reaches a hidden row.
        expect(focused.inView).toBe(true);
        reached = true;
        break;
      }
    }
    expect(reached).toBe(true);
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __restoreOne?: Array<{ sessionId: string }> }).__restoreOne ?? [])).toEqual([{ sessionId: 'saved-' + tier.count, nativeId: null }]);
    // The retry failed again, so the last row is still there and still readable.
    await expect(page.locator('[data-restore-row="saved-' + tier.count + '"]')).toContainText('原会话已被删除');
  });
}

test('a completed record does not take a selection the user made afterwards', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, {
    __savedRestores: [
      { id: 'r1', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', startedAt: 1, stoppedAt: 2, nativeId: null, accountId: null, contextId: null },
      { id: 'r2', toolId: 'claude_code', projectId: null, directory: 'D:/later', mode: 'normal', startedAt: 3, stoppedAt: 4, nativeId: null, accountId: null, contextId: null },
    ],
    __restoreScript: [
      { event: { savedSessionId: 'r1', stage: 'restored', session: { id: 'fast-1', toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() } } },
      { event: { savedSessionId: 'r2', stage: 'starting' }, hold: true },
      { event: { savedSessionId: 'r2', stage: 'restored', session: { id: 'fast-2', toolId: 'claude_code', projectId: null, directory: 'D:/later', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() } } },
    ],
  }));
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  // A restored session joins the list without taking a selection the workbench already had.
  await expect(page.locator('[data-session-id="fast-1"]')).toBeVisible();
  await expect(page.locator('[data-session-id="s1"]')).toHaveAttribute('aria-selected', 'true');
  // The user picks the restored session; the record that completes later must not steal it.
  await page.locator('[data-session-id="fast-1"]').click();
  await expect(page.locator('[data-session-id="fast-1"]')).toHaveAttribute('aria-selected', 'true');
  await page.evaluate(() => (window as unknown as { __restoreRelease: () => void }).__restoreRelease());
  await expect(page.locator('[data-session-id="fast-2"]')).toBeVisible();
  await expect(page.locator('[data-session-id="fast-1"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-session-id="fast-2"]')).toHaveAttribute('aria-selected', 'false');
});

test('no saved records shows the original empty workbench instead of a restore prompt', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { __emptySessions: true }));
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
  await expect(page.getByLabel('待恢复的会话')).toHaveCount(0);
  // No saved record means no restore call at all.
  expect(await page.evaluate(() => (window as unknown as { __restoreCalls?: number }).__restoreCalls ?? 0)).toBe(0);
});

test('replay uses the native grid before interpreting cursor-addressed output', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __twoSessions: true, __replayOverride: { dataBase64: btoa('codex-ready\x1b[1;100HX\x1b[6n'), endOffset: 27, cols: 120, rows: 30 } });
  });
  await openWorkbench(page);
  await expect.poll(() => writes(page)).toContain('\x1b[1;101R');
});

test('replayed history of an older session does not answer its old device queries', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __oldSessions: true, __replayOverride: { dataBase64: btoa('codex-ready\x1b[c\x1b[6n\x1b]11;?\x07\r\n> '), endOffset: 30, cols: 120, rows: 30 } });
  });
  await openWorkbench(page);
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('codex-ready');
  await page.waitForTimeout(150);
  expect(await writes(page)).toEqual([]);
  // Live queries after the replay are still answered.
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\x1b[6n'));
  await expect.poll(() => writes(page)).toContainEqual(expect.stringMatching(/^\x1b\[\d+;\d+R$/));
});

test('find can match case, line spacing persists, shortcuts are listed, and the rail collapses to icons', async ({ page }) => {
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\r\nCODEX-READY\r\n> '));
  await page.keyboard.press('Control+Shift+F');
  const find = stage.getByRole('searchbox', { name: '在终端输出中查找…' });
  await find.fill('codex-ready');
  await expect(stage.getByRole('search')).toContainText('1 / 2');
  await stage.getByRole('button', { name: '区分大小写', exact: true }).click();
  await expect(stage.getByRole('search')).toContainText('1 / 1');
  await expect(find).toBeFocused();
  await page.keyboard.press('Escape');

  // Bottom status bar is removed; display settings & shortcuts open from the unified top-bar menu.
  await expect(stage.locator('footer')).toHaveCount(0);
  const appearance = await openAppearanceDialog(page);
  await appearance.getByRole('radio', { name: '宽松', exact: true }).click();
  await expect(appearance.getByRole('radio', { name: '宽松', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-density'))).toBe('relaxed');
  await page.keyboard.press('Escape');

  const shortcuts = await openShortcutsDialog(page);
  await expect(shortcuts).toContainText('分屏');
  await expect(shortcuts).toContainText('查找输出');
  await page.keyboard.press('Escape');
  await expect(shortcuts).toHaveCount(0);

  const rail = page.getByRole('complementary', { name: '会话列表' });
  // The session list is docked in the app sidebar; folding the sidebar leaves one icon rail.
  await page.getByRole('button', { name: '折叠侧栏', exact: true }).click();
  await expect(rail).toHaveAttribute('data-slim', 'true');
  await expect.poll(async () => (await page.getByLabel('主导航').boundingBox())!.width).toBeLessThan(80);
  await expect(page.getByRole('tab', { name: /Codex/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-rail-slim'))).toBe('true');
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await expect(rail).not.toHaveAttribute('data-slim', 'true');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-rail-slim'))).toBe('false');
  expect(await writes(page)).toEqual([]);
});

test('terminal display preferences sync both ways between settings and a live workbench', async ({ page }) => {
  await openWorkbench(page);
  const nav = page.getByRole('navigation', { name: '页面' });
  // Settings writes reach the still-mounted workbench behind the modal.
  await nav.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '终端与启动', exact: true }).click();
  const display = page.getByRole('region', { name: '终端显示' });
  await display.getByRole('button', { name: '增大终端字号' }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-font-size'))).toBe('15');
  await display.getByRole('radio', { name: '深色终端', exact: true }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-terminal-theme'))).toBe('dark');
  await expect(activeTerminalTheme(page)).toHaveAttribute('data-term-theme', 'dark');
  await display.getByRole('switch', { name: '提示音' }).uncheck();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-sound'))).toBe('false');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '设置', exact: true })).toHaveCount(0);
  // The workbench panel reads the shared store, not a stale snapshot.
  const appearance = await openAppearanceDialog(page);
  await expect(appearance.getByRole('button', { name: '重置默认字号（14px）' })).toHaveText('15px');
  await expect(appearance.getByRole('button', { name: '深色终端', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(appearance.getByRole('switch', { name: /提示音/ })).toHaveAttribute('aria-checked', 'false');
  await appearance.getByRole('radio', { name: '宽松', exact: true }).click();
  await page.keyboard.press('Escape');
  // Workbench writes reach settings on reopen.
  await nav.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '终端与启动', exact: true }).click();
  const reopened = page.getByRole('region', { name: '终端显示' });
  await expect(reopened.getByRole('radio', { name: '宽松', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(reopened.getByRole('button', { name: '重置默认字号（14px）' })).toHaveText('15px');
  expect(await writes(page)).toEqual([]);
});

test('double-clicks and Mod+Shift+B toggle the rail and focus mode; middle-click removes an ended session', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await page.setViewportSize({ width: 1280, height: 800 });
  await openWorkbench(page);
  const root = workbenchRoot(page);
  const rail = page.getByRole('complementary', { name: '会话列表' });
  const stage = page.getByRole('region', { name: '当前会话' });
  const codex = page.getByRole('tab', { name: /Codex/ });

  // Double-clicking a session's icon collapses the rail; the slim icon expands it again.
  await codex.locator('[data-rail-icon]').dblclick();
  await expect(rail).toHaveAttribute('data-slim', 'true');
  await codex.locator('[data-rail-icon]').dblclick();
  await expect(rail).not.toHaveAttribute('data-slim', 'true');

  // The title bar icon does the same, and the keyboard shortcut works from the terminal.
  await stage.locator('[data-stage-icon]').dblclick();
  await expect(rail).toHaveAttribute('data-slim', 'true');
  await page.locator('.xterm-helper-textarea:visible').focus();
  await page.keyboard.press('Control+Shift+B');
  await expect(rail).not.toHaveAttribute('data-slim', 'true');
  expect(await writes(page)).toEqual([]);

  // Double-clicking the bare title bar enters focus mode; the stage icon brings the rail back.
  const header = stage.locator('header').first();
  const box = (await header.boundingBox())!;
  const toolbar = (await stage.getByRole('toolbar', { name: '终端操作' }).boundingBox())!;
  await page.mouse.dblclick(toolbar.x - 24, box.y + box.height / 2);
  await expect(root).toHaveAttribute('data-focus-mode', 'true');
  await expect(rail).toBeHidden();
  // The whole app sidebar steps aside; the terminal canvas starts at the window edge.
  await expect(page.getByLabel('主导航')).toBeHidden();
  await expect.poll(async () => (await page.locator('main').boundingBox())!.x).toBeLessThan(20);
  await stage.locator('[data-stage-icon]').dblclick();
  await expect(root).not.toHaveAttribute('data-focus-mode', 'true');
  await expect(rail).toBeVisible();
  await expect(page.getByLabel('主导航')).toBeVisible();

  // Middle-click closes an ended session like a browser tab.
  await page.evaluate(() => (window as unknown as { __exit: (code: number, id: string) => void }).__exit(0, 's2'));
  const claude = page.getByRole('tab', { name: /Claude Code/ });
  await expect(claude).toContainText('已结束');
  await claude.click({ button: 'middle' });
  await expect(claude).toHaveCount(0);
  await expect(codex).toBeVisible();
});

test('the workbench shares one sidebar: sessions on top, page icons in one row below, and no card around the terminal', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await page.setViewportSize({ width: 1360, height: 860 });
  await openWorkbench(page);
  const sidebar = page.getByLabel('主导航');
  const nav = page.getByRole('navigation', { name: '页面' });
  const rail = page.getByRole('complementary', { name: '会话列表' });
  const stage = page.getByRole('region', { name: '当前会话' });
  const pageOrder = ['工作台', '首页', '工具', '资料库', '记录', '设置'];

  // One column: the session list is docked inside the app sidebar, right under its title row;
  // the page icons are one row at the foot of the sidebar.
  await expect(sidebar.getByRole('tablist', { name: '会话列表' })).toBeVisible();
  await expect(workbenchRoot(page).getByRole('tablist', { name: '会话列表' })).toHaveCount(0);
  const navBox = (await nav.boundingBox())!;
  const railBox = (await rail.boundingBox())!;
  expect(navBox.height).toBeLessThan(48);
  expect(navBox.y).toBeGreaterThan(railBox.y + railBox.height - 1);
  expect(railBox.y).toBeLessThan(80);
  // The sidebar defaults to 248px, which still has room for every page icon.
  expect(Math.round((await sidebar.boundingBox())!.width)).toBe(248);
  for (const name of pageOrder) await expect(nav.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(nav.getByRole('button', { name: '工作台', exact: true }).locator('.nav-text')).toBeHidden();
  const more = nav.getByRole('button', { name: '更多页面' });
  const moreMenu = page.getByRole('menu', { name: '更多页面' });
  await expect(more).toHaveCount(0);
  const navRow = await nav.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(navRow.scroll).toBeLessThanOrEqual(navRow.client + 1);
  // The terminal fills the canvas: no second frame, and no reserved scrollbar lane beside it.
  const frame = await stage.locator('header').evaluate((header) => {
    const window = header.parentElement!;
    const style = getComputedStyle(window);
    const canvas = document.querySelector<HTMLElement>('main')!;
    return { border: style.borderTopWidth, radius: style.borderTopLeftRadius, gap: canvas.getBoundingClientRect().right - window.getBoundingClientRect().right };
  });
  expect(frame).toEqual({ border: '0px', radius: '0px', gap: 0 });

  // The rail edge resizes the whole sidebar and keeps the stored width.
  const handle = page.getByRole('separator', { name: '拖动调整会话栏宽度，双击还原' });
  const handleBox = (await handle.boundingBox())!;
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 200);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + 60, handleBox.y + 200, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBeGreaterThan(300);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-rail-width'))).not.toBeNull();
  // Only when the row runs out of room does the overflow fold into the more menu, in page order.
  await handle.focus();
  for (let step = 0; step < 12; step++) await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBeLessThan(230);
  await expect(more).toBeVisible();
  const shown = await nav.locator('button[aria-current], button:not([aria-haspopup])').filter({ visible: true }).evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));
  await more.click();
  const folded = (await moreMenu.getByRole('menuitem').allTextContents()).map((text) => text.replace(/Ctrl\+.$/, ''));
  expect([...shown, ...folded]).toEqual(pageOrder);
  expect(folded.length).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(moreMenu).toHaveCount(0);
  // The menu reaches the folded pages.
  await more.click();
  await moreMenu.getByRole('menuitem', { name: /设置/ }).click();
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '设置' })).toHaveCount(0);
  await page.getByRole('separator', { name: '拖动调整会话栏宽度，双击还原' }).dblclick();
  await expect(more).toHaveCount(0);

  // Ctrl+\ folds the workbench sidebar to one icon rail and remembers it as the rail preference,
  // separately from the other pages' sidebar preference.
  await stage.locator('header h2').click();
  await page.keyboard.press('Control+Backslash');
  await expect(rail).toHaveAttribute('data-slim', 'true');
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeLessThan(80);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-rail-slim'))).toBe('true');
  expect(await page.evaluate(() => localStorage.getItem('cliora:sidebar-collapsed'))).not.toBe('true');
  // The folded rail: new session and the sessions on top, the workspace pages and "more" at the foot.
  const slimRail = (await rail.boundingBox())!;
  const slimNav = (await nav.boundingBox())!;
  expect(slimNav.y).toBeGreaterThan(slimRail.y + slimRail.height - 1);
  await expect(rail.getByRole('button', { name: '新建会话' })).toBeVisible();
  await expect(nav.getByRole('button', { name: '工作台', exact: true })).toBeVisible();
  await expect(nav.getByRole('button', { name: '首页', exact: true })).toBeVisible();
  // In the icon rail the more menu opens beside the rail instead of over the sessions.
  await more.click();
  const moreRight = await more.evaluate((element) => element.getBoundingClientRect().right);
  await expect.poll(async () => (await moreMenu.boundingBox())?.x ?? -1).toBeGreaterThan(moreRight);
  expect((await moreMenu.getByRole('menuitem').allTextContents()).map((text) => text.replace(/Ctrl\+.$/, ''))).toEqual(['工具', '资料库', '记录', '设置']);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Backslash');
  await expect(rail).not.toHaveAttribute('data-slim', 'true');

  // Focus mode hides the whole sidebar; leaving it brings the pages and sessions back.
  await stage.getByRole('button', { name: '专注模式（隐藏侧栏）' }).click();
  await expect(rail).toHaveCount(0);
  await expect(sidebar).toBeHidden();
  await stage.getByRole('button', { name: '退出专注模式（显示侧栏）' }).click();
  await expect(rail).toBeVisible();
  await expect(sidebar).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:workbench-rail-slim'))).toBe('false');

  // Any page is one click away; other pages get the labelled list back without the sessions.
  await expect(nav.getByRole('button', { name: '更多页面' })).toHaveCount(0);
  await nav.getByRole('button', { name: '记录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '记录', exact: true })).toBeVisible();
  await expect(rail).toHaveCount(0);
  await expect(nav.getByRole('button', { name: '记录', exact: true }).locator('.nav-text')).toBeVisible();
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  await expect(sidebar.getByRole('tablist', { name: '会话列表' })).toBeVisible();

  // Narrow windows collapse the sidebar to a single top bar and tuck the session list into the stage-bar switcher popover (R7).
  await page.setViewportSize({ width: 640, height: 760 });
  await expect(page.locator('[data-narrow-session-trigger]')).toBeVisible();
  await expect(sidebar.getByRole('tablist', { name: '会话列表' })).toHaveCount(0);
  await page.locator('[data-narrow-session-trigger]').click();
  await expect(page.locator('[data-narrow-session-popover]').getByRole('tablist', { name: '会话列表' })).toBeVisible();
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('the launcher follows the start preference saved in Settings', async ({ page }) => {
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.locator('[data-launcher-submit]')).toHaveAttribute('data-variant', 'primary');
  // The launcher decides one launch; it does not nest another settings dialog.
  await expect(launcher.getByRole('button', { name: /工作树设置|管理工作树/ })).toHaveCount(0);
  await expect(launcher.getByRole('radiogroup', { name: '启动位置', exact: true }).getByRole('radio', { name: /^当前目录/ })).toHaveAttribute('aria-checked', 'true');
  await launcher.locator('[data-launcher-back]').click();
  // The preference is changed in Settings while the workbench stays mounted.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '工作树', exact: true }).click();
  const setting = page.getByRole('radiogroup', { name: '启动偏好' });
  await expect(setting.getByRole('radio', { name: /^直接开始/ })).toHaveAttribute('aria-checked', 'true');
  await setting.getByRole('radio', { name: /^新建工作树/ }).click();
  await expect(setting.getByRole('radio', { name: /^新建工作树/ })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('status').filter({ hasText: '启动位置已保存。' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(launcher.getByRole('radiogroup', { name: '启动位置', exact: true }).getByRole('radio', { name: /Worktree/ })).toHaveAttribute('aria-checked', 'true');
  await launcher.getByLabel('初始提示词（可选）').fill('feat: hello?\nmore');
  await launcher.locator('[data-launcher-submit]').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __launches: Array<Record<string, unknown>> }).__launches)).toEqual([
    expect.objectContaining({ worktreeIntent: 'preference', taskText: 'feat: hello?', initialPrompt: 'feat: hello?\nmore' }),
  ]);
  expect(await page.evaluate(() => (window as unknown as { __worktreeSaves: string[] }).__worktreeSaves)).toEqual(['worktree']);
});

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

test('an ended session restarts in the directory it already had and still offers Open another', async ({ page }) => {
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('codex-ready');
  await page.evaluate(() => (window as unknown as { __exit: (code: number) => void }).__exit(0));
  await page.getByRole('button', { name: '更多终端操作' }).click();
  const endedMenu = page.getByRole('menu', { name: '终端操作' });
  await endedMenu.locator('[data-stage-menu-create]').click();
  const createSub = page.locator('[data-workbench-menu="submenu"]');
  await expect(createSub.getByRole('menuitem', { name: '再开一个', exact: true })).toBeVisible();
  await expect(createSub.getByRole('menuitem', { name: '重新启动' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '重新启动' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __launches: Array<Record<string, unknown>> }).__launches.at(-1))).toMatchObject({
    worktreeIntent: 'given', directory: 'C:/work', interaction: 'terminal',
  });
});

test('a disconnected local CLI stops showing output activity and resumes its original session', async ({ page }) => {
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('codex-ready');
  await page.evaluate(() => {
    const harness = window as unknown as { __output: (text: string) => void; __exit: (code: number) => void };
    harness.__output('Disconnected from this task. Any running work continues.\r\n');
    harness.__exit(0);
  });
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage.locator('[data-stage-icon] [data-activity-slot="stage"]')).toHaveAttribute('data-activity-icon', 'ended');
  await stage.getByRole('button', { name: '恢复会话', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __restoreChoice: unknown }).__restoreChoice)).toEqual({ sessionId: 's1', nativeId: null });
  await expect(page.locator('[data-pane-session="resumed-s1"]')).toBeVisible();
  await expect(page.locator('[data-pane-session="s1"]')).toHaveCount(0);
  await expect(stage.getByRole('button', { name: '快捷输入', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => (window as unknown as { __launches?: unknown[] }).__launches ?? [])).toEqual([]);
});

for (const removal of ['single'] as const) {
  test(`recovery events replace a crashed tab before the report and allow ${removal} removal`, async ({ page }) => {
    await page.addInitScript(() => Object.assign(window, { __reconnectEvents: true, __twoSessions: true }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('codex-ready');
    const stage = page.getByRole('region', { name: '当前会话' });
    // Repeat recovery to include a tab that was itself delivered by a restore event.
    for (const id of ['s1', 'resumed-s1']) {
      await page.evaluate(id => (window as unknown as { __exit: (code: number, id: string) => void }).__exit(-1073740940, id), id);
      await stage.getByRole('button', { name: '恢复会话', exact: true }).click();
      await expect(page.locator(`[data-pane-session="${id}"]`)).toHaveCount(0);
      await expect(page.locator(`[data-pane-session="resumed-${id}"]`)).toBeVisible();
      await page.evaluate(() => (window as unknown as { __reconnectRelease: () => void }).__reconnectRelease());
      await expect(stage.getByRole('button', { name: '快捷输入', exact: true })).toBeEnabled();
      await expect(page.getByRole('tab', { name: /Codex/ })).toHaveCount(1);
    }
    await page.evaluate(() => (window as unknown as { __exit: (code: number, id: string) => void }).__exit(0, 'resumed-resumed-s1'));
    if (removal === 'single') {
      await page.locator('[role="tab"][data-session-id="resumed-resumed-s1"]').hover();
    }
    await page.getByRole('button', { name: removal === 'single' ? /^移除会话：/ : '清理已结束', exact: removal === 'clear' }).click();
    await expect(page.getByRole('tab', { name: /Codex/ })).toHaveCount(0);
    // A fresh list must not resurrect an event-delivered session from the pending cache.
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    await expect(page.getByRole('tab', { name: /Codex/ })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /Claude Code/ })).toHaveCount(1);
    await expect(page.getByText('会话不存在', { exact: false })).toHaveCount(0);
  });
}

test('local reconnect keeps the ended terminal when recovery fails and offers candidate selection', async ({ page }) => {
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.locator('.xterm-accessibility-tree').first()).toContainText('codex-ready');
  await page.evaluate(() => {
    Object.assign(window, { __reconnectFailure: { detail: '尚未找到原生会话记录', candidates: [] } });
    (window as unknown as { __exit: (code: number) => void }).__exit(0);
  });
  const stage = page.getByRole('region', { name: '当前会话' });
  await stage.getByRole('button', { name: '恢复会话', exact: true }).click();
  await expect(page.getByText('尚未找到原生会话记录', { exact: true }).first()).toBeVisible();
  await expect(page.locator('[data-pane-session="s1"]')).toBeVisible();
  await page.evaluate(() => Object.assign(window, { __reconnectFailure: { detail: '请选择原会话', candidates: [
    { nativeId: 'native-one', title: '第一条原会话', startedAt: null, updatedAt: null },
    { nativeId: 'native-two', title: '第二条原会话', startedAt: null, updatedAt: null },
  ] } }));
  await stage.getByRole('button', { name: '恢复会话', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '选择要恢复的原会话' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: /第二条原会话/ }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-pane-session="resumed-s1"]')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __restoreChoice: unknown }).__restoreChoice)).toEqual({ sessionId: 's1', nativeId: 'native-two' });
});

test('an unrecognized worktree preference is shown and is not rewritten', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __worktreeLaunchError: '启动偏好格式无法识别' }); });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '工作树', exact: true }).click();
  const setting = page.getByRole('radiogroup', { name: '启动偏好' });
  await expect(setting.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(page.locator('#settings-worktree-launch').getByRole('alert')).toContainText('格式无法识别');
  await page.keyboard.press('Escape');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  const place = launcher.getByRole('radiogroup', { name: '启动位置', exact: true });
  await expect(place.getByRole('radio', { name: /^当前目录/ })).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => (window as unknown as { __worktreeSaves?: string[] }).__worktreeSaves ?? [])).toEqual([]);
});

test('an unprepared worktree carries no environment mark, and only ledger worktrees can be removed', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __twoSessions: true,
      __ledger: [{ mainCheckout: 'C:/repo', worktreePath: 'C:/work', branch: 'feat-hello', environment: 'unprepared' }],
      __worktrees: [
        { name: 'repo', branch: 'main', path: 'C:/repo', current: false },
        { name: 'feat-hello', branch: 'feat-hello', path: 'C:/work', current: true },
        { name: 'external', branch: 'external', path: 'C:/external', current: false },
      ],
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage).toBeVisible();
  await expect(stage).not.toContainText('环境未准备');
  // R13: Worktree management lives in the directory/branch capsule (and Cmd+K), not duplicated in Stage More menu.
  const setup = await openWorktreeSetup(page);
  await expect(setup.getByRole('button', { name: /清理 feat-hello/ })).toBeVisible();
  await expect(setup.getByRole('button', { name: /清理 main/ })).toHaveCount(0);
  await expect(setup.getByRole('button', { name: /清理 external/ })).toHaveCount(0);
  await expect(setup.getByRole('button', { name: /清理 repo/ })).toHaveCount(0);
  // The session's repository setup command is offered in the same dialog.
  await expect(setup.getByRole('textbox', { name: '准备命令' })).toBeVisible();
  await expect(setup.getByRole('radiogroup', { name: '启动偏好' })).toHaveCount(0);
  await expect(setup).not.toContainText('环境未准备');
});

/** Worktree management (cleanup, setup command) opens as a dialog from the directory/branch capsule or Cmd+K (R13). */
async function openWorktreeSetup(page: Page) {
  await expect(page.getByRole('region', { name: '当前会话' })).toBeVisible();
  const gitChip = page.locator('[data-stage-git-chip]');
  if (await gitChip.count()) {
    await gitChip.click();
    await page.getByRole('menuitem', { name: /管理工作树/ }).click();
  } else {
    const inTerminal = await page.evaluate(() => Boolean(document.activeElement?.closest('.xterm')));
    await page.keyboard.press(inTerminal ? 'Control+Shift+k' : 'Control+k');
    const palette = page.locator('[data-command-palette]');
    await expect(palette).toBeVisible();
    await palette.getByRole('combobox').fill('管理工作树');
    await palette.locator('[data-command-id="action:worktree-setup"]').click();
  }
  const setup = page.getByRole('dialog', { name: '管理工作树' });
  await expect(setup).toBeVisible();
  return setup;
}

test('removing a dirty worktree waits for confirmation and can be cancelled', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __ledger: [{ mainCheckout: 'C:/work', worktreePath: 'C:/work-task', branch: 'feat-hello', environment: 'prepared' }],
      __cleanupNeedsConfirm: true,
      __cleanupDetail: '将丢弃未提交的改动：\n?? note.txt',
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('region', { name: '当前会话' })).not.toContainText('环境未准备');
  const setup = await openWorktreeSetup(page);
  await setup.getByRole('button', { name: /清理 feat-hello/ }).click();
  const confirm = page.getByRole('dialog', { name: '清理这个工作树？' });
  await expect(confirm).toContainText('note.txt');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __cleanups: Array<{ confirm: boolean }> }).__cleanups)).toEqual([{ path: 'C:/work-task', confirm: false }]);
  // Cancelling keeps the management dialog open on the same list.
  await expect(setup).toBeVisible();
  await setup.getByRole('button', { name: /清理 feat-hello/ }).click();
  await page.getByRole('dialog', { name: '清理这个工作树？' }).getByRole('button', { name: '丢弃并清理' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __cleanups: Array<{ confirm: boolean }> }).__cleanups)).toEqual([
    { path: 'C:/work-task', confirm: false },
    { path: 'C:/work-task', confirm: false },
    { path: 'C:/work-task', confirm: true },
  ]);
});

test('a worktree another tool deleted is marked and can be forgotten, one or all at once', async ({ page }) => {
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
  await expect(setup.getByText('目录已不存在')).toHaveCount(3);
  // A missing folder is never reported as an error that blocks removal.
  await expect(setup.getByRole('alert')).toHaveCount(0);
  const goneA = setup.getByRole('button', { name: /清理 gone-a/ });
  await expect(goneA).toHaveText('移除');
  await expect(setup.getByRole('button', { name: /清理 feat-hello/ })).toHaveText('清理');
  await goneA.click();
  await expect(setup.getByRole('button', { name: /清理 gone-a/ })).toHaveCount(0);
  await setup.getByRole('button', { name: '移除失效的 2 个' }).click();
  await expect(setup.getByText('目录已不存在')).toHaveCount(0);
  await expect(setup.getByRole('button', { name: /清理 feat-hello/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __cleanups: unknown[] }).__cleanups)).toEqual([
    { path: 'C:/work-gone-a', confirm: false },
    { path: 'C:/work-gone-b', confirm: false },
    { path: 'C:/work-gone-c', confirm: false },
  ]);
});

test('a git failure while removing a worktree keeps the reason on screen', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __ledger: [{ mainCheckout: 'C:/work', worktreePath: 'C:/work-task', branch: 'feat-hello', environment: 'prepared' }],
      __cleanupError: 'Git 无法删除工作树：locked',
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const setup = await openWorktreeSetup(page);
  await setup.getByRole('button', { name: /清理 feat-hello/ }).click();
  await expect(setup.getByRole('alert')).toContainText('locked');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __cleanups: unknown[] }).__cleanups)).toEqual([{ path: 'C:/work-task', confirm: false }]);
});

test('worktree management opens on the current project and scales to hundreds of worktrees', async ({ page }) => {
  await page.addInitScript(() => {
    const ledger = [];
    for (let index = 0; index < 150; index++) ledger.push({ mainCheckout: 'C:/work', worktreePath: `C:/trees/work-${index}`, branch: `feat/task-${index}`, environment: 'prepared' });
    for (let index = 0; index < 80; index++) ledger.push({ mainCheckout: 'D:/other', worktreePath: `D:/trees/other-${index}`, branch: `feat/other-${index}`, environment: 'prepared' });
    Object.assign(window, { __ledger: ledger });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const setup = await openWorktreeSetup(page);
  const scope = setup.getByRole('radiogroup', { name: '显示范围' });
  // Only this project's worktrees, and only one page of them, are rendered at first.
  await expect(scope.getByRole('radio', { name: /work 150/ })).toHaveAttribute('aria-checked', 'true');
  await expect(setup.getByRole('button', { name: /^清理 feat\/task-/ })).toHaveCount(60);
  await expect(setup.getByRole('button', { name: /^清理 feat\/other-/ })).toHaveCount(0);
  await setup.getByRole('button', { name: '再显示 60 个' }).click();
  await expect(setup.getByRole('button', { name: /^清理 feat\/task-/ })).toHaveCount(120);
  // The filter narrows by branch or path.
  const filter = setup.getByRole('searchbox', { name: '筛选工作树' });
  await filter.fill('task-14');
  await expect(setup.getByRole('button', { name: /^清理 feat\/task-/ })).toHaveCount(11);
  await filter.fill('no-such-branch');
  await expect(setup).toContainText('没有匹配“no-such-branch”的工作树。');
  await filter.press('Escape');
  await expect(filter).toHaveValue('');
  await expect(setup).toBeVisible();
  // Every project stays one click away, grouped by repository.
  await scope.getByRole('radio', { name: /全部项目 230/ }).click();
  await filter.fill('other-7');
  await expect(setup.getByRole('button', { name: /^清理 feat\/other-7/ })).toHaveCount(11);
  await expect(setup.locator('li[title="D:/other"]')).toContainText('other');
});

test('the worktree menu filters a long list and reads status only for the rows it shows', async ({ page }) => {
  await page.addInitScript(() => {
    const trees = [{ name: 'repo', branch: 'main', path: 'C:/repo', current: false }, { name: 'work', branch: 'feat-hello', path: 'C:/work', current: true }];
    for (let index = 0; index < 200; index++) trees.push({ name: `wt-${index}`, branch: `feat/wt-${index}`, path: `C:/trees/wt-${index}`, current: false });
    Object.assign(window, { __worktrees: trees });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const chip = page.getByRole('button', { name: /在工作树中新开会话/ });
  await chip.click();
  const menu = page.getByRole('menu', { name: '在工作树中新开会话' });
  await expect(menu.getByRole('menuitemradio')).toHaveCount(30);
  await expect(menu).toContainText('还有 172 个未显示');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __statusReads?: string[] }).__statusReads?.length ?? 0)).toBe(30);
  await menu.getByRole('searchbox', { name: '筛选工作树' }).fill('wt-19');
  // The current checkout stays on top; the filter keeps the rest to matches.
  await expect(menu.getByRole('menuitemradio')).toHaveCount(12);
  await expect(menu.getByRole('menuitemradio').first()).toHaveAttribute('aria-checked', 'true');
  await expect(menu.getByRole('menuitemradio').nth(11)).toContainText('没有未提交改动');
  expect(await page.evaluate(() => new Set((window as unknown as { __statusReads?: string[] }).__statusReads).size)).toBeLessThanOrEqual(41);
  // The count says how many matched, not counting the current checkout kept on top.
  await expect(menu.getByText('11 / 202', { exact: true })).toBeVisible();
  // Rows scroll on their own: the actions below a long list stay on screen.
  await menu.getByRole('searchbox', { name: '筛选工作树' }).fill('');
  await expect(menu.getByRole('menuitem', { name: '管理工作树…' })).toBeInViewport();
  await expect(menu.getByRole('menuitem', { name: '新建工作树…' })).toBeInViewport();
});

test('settings can save one prepare command for a project repository', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __projects: [
      { id: 'p1', name: 'Shop', path: 'C:/work', available: true, preferredTool: null, lastOpened: 2, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} },
      { id: 'p2', name: 'Docs', path: 'C:/docs', available: true, preferredTool: null, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} },
    ] });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '工作树', exact: true }).click();
  // Every project's command is read and listed at once; nothing is chosen from a menu first.
  await expect.poll(() => page.evaluate(() => (window as unknown as { __prepareReads?: string[] }).__prepareReads ?? [])).toEqual(expect.arrayContaining(['C:/work', 'C:/docs']));
  const list = page.getByRole('list', { name: '仓库设置' });
  const shop = list.getByRole('listitem').filter({ hasText: 'Shop' });
  await expect(shop).toContainText('未设置');
  await shop.getByRole('button', { name: '编辑 Shop 的准备命令' }).click();
  const input = shop.getByRole('textbox', { name: 'Shop 的准备命令' });
  await expect(input).toBeFocused();
  await input.fill('npm ci');
  await shop.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __prepareSaves?: Array<{ directory: string; command: string }> }).__prepareSaves ?? [])).toEqual([{ directory: 'C:/work', command: 'npm ci' }]);
  await expect(page.getByRole('status').filter({ hasText: '已保存「Shop」的准备命令。' })).toBeVisible();
  // Escape leaves an edit without writing.
  const docs = list.getByRole('listitem').filter({ hasText: 'Docs' });
  await docs.getByRole('button', { name: '编辑 Docs 的准备命令' }).click();
  await docs.getByRole('textbox', { name: 'Docs 的准备命令' }).fill('ignored');
  await docs.getByRole('textbox', { name: 'Docs 的准备命令' }).press('Escape');
  await expect(docs.getByRole('textbox')).toHaveCount(0);
  await page.evaluate(() => { (window as unknown as { __prepareSaveFails?: boolean }).__prepareSaveFails = true; });
  await docs.getByRole('button', { name: '编辑 Docs 的准备命令' }).click();
  await docs.getByRole('textbox', { name: 'Docs 的准备命令' }).fill('pnpm i');
  await docs.getByRole('textbox', { name: 'Docs 的准备命令' }).press('Enter');
  await expect(docs.getByRole('alert')).toContainText('保存失败');
  await expect(docs.getByRole('textbox', { name: 'Docs 的准备命令' })).toHaveValue('pnpm i');
});

test('settings can save, refuse and clear a default base for a project repository', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __projects: [
      { id: 'p1', name: 'Shop', path: 'C:/work', available: true, preferredTool: null, lastOpened: 2, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} },
    ] });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '工作树', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __defaultBaseReads?: string[] }).__defaultBaseReads ?? [])).toEqual(['C:/work']);
  const shop = page.getByRole('list', { name: '仓库设置' }).getByRole('listitem').filter({ hasText: 'Shop' });
  await expect(shop).toContainText('跟随远程主干');
  await shop.getByRole('button', { name: '编辑 Shop 的默认基点' }).click();
  const input = shop.getByRole('textbox', { name: 'Shop 的默认基点' });
  await expect(input).toBeFocused();
  // A ref native cannot resolve is refused and the draft stays for correction.
  await input.fill('origin/missing');
  await input.press('Enter');
  await expect(shop.getByRole('alert')).toContainText('origin/missing 不存在');
  await expect(input).toHaveValue('origin/missing');
  await input.fill('origin/develop');
  await shop.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '已将「Shop」的默认基点设为 origin/develop。' })).toBeVisible();
  await expect(shop.getByRole('textbox')).toHaveCount(0);
  await expect(shop.getByRole('alert')).toHaveCount(0);
  await expect(shop).toContainText('origin/develop');
  // The prepare command line is untouched by a base edit.
  await expect(shop).toContainText('未设置');
  await shop.getByRole('button', { name: '编辑 Shop 的默认基点' }).click();
  await shop.getByRole('textbox', { name: 'Shop 的默认基点' }).fill('');
  await shop.getByRole('textbox', { name: 'Shop 的默认基点' }).press('Enter');
  await expect(page.getByRole('status').filter({ hasText: '「Shop」的新工作树已恢复跟随远程主干。' })).toBeVisible();
  await expect(shop).toContainText('跟随远程主干');
  expect(await page.evaluate(() => (window as unknown as { __defaultBaseSaves?: unknown[] }).__defaultBaseSaves)).toEqual([
    { directory: 'C:/work', reference: 'origin/missing' },
    { directory: 'C:/work', reference: 'origin/develop' },
    { directory: 'C:/work', reference: '' },
  ]);
  expect(await page.evaluate(() => (window as unknown as { __prepareSaves?: unknown[] }).__prepareSaves ?? [])).toEqual([]);
});

test('settings lists created worktrees, keeps one in use, and removes stale records', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __ledger: [
        { mainCheckout: 'C:/repo', worktreePath: 'C:/work', branch: 'feat-hello', environment: 'prepared' },
        { mainCheckout: 'C:/repo', worktreePath: 'C:/work-gone-a', branch: 'gone-a', environment: 'prepared', missing: true },
        { mainCheckout: 'C:/repo', worktreePath: 'C:/work-gone-b', branch: 'gone-b', environment: 'prepared', missing: true },
      ],
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '工作树', exact: true }).click();
  const list = page.getByRole('list', { name: '栖点创建的工作树' });
  // The running Codex session holds C:/work: it is marked and cannot be cleaned from here.
  // Rows sit inside a repository group; the innermost item is the worktree itself.
  const used = list.getByRole('listitem').filter({ hasText: 'feat-hello' }).last();
  await expect(used).toContainText('使用中');
  await expect(used.getByRole('button', { name: '清理 feat-hello' })).toBeDisabled();
  await expect(list.getByText('目录已不存在')).toHaveCount(2);
  await page.getByRole('button', { name: '移除 2 条失效记录' }).click();
  await expect(list.getByText('目录已不存在')).toHaveCount(0);
  await expect(used).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __cleanups: unknown[] }).__cleanups)).toEqual([
    { path: 'C:/work-gone-a', confirm: false },
    { path: 'C:/work-gone-b', confirm: false },
  ]);
});

test('the worktree menu shows real changes and unknown on a failed read', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __gitContext: { branch: 'feat-hello', commit: null, worktree: null, repository: 'repo' },
      __ledger: [{ mainCheckout: 'C:/repo', worktreePath: 'C:/work', branch: 'feat-hello', environment: 'unprepared' }],
      __worktrees: [
        { name: 'repo', branch: 'main', path: 'C:/repo', current: false },
        { name: 'feat-hello', branch: 'feat-hello', path: 'C:/work', current: true },
        { name: 'external', branch: 'a-very-long-branch-name-that-should-still-fit-inside-the-menu', path: 'C:/external', current: false },
      ],
      __worktreeStatus: {
        'C:/repo': { worktreePath: 'C:/repo', managed: false, environment: null, branch: 'main', headOid: null, uncommittedFiles: 3, state: 'ready', reason: null },
        'C:/work': { worktreePath: 'C:/work', managed: true, environment: 'unprepared', branch: 'feat-hello', headOid: null, uncommittedFiles: 0, state: 'ready', reason: null },
      },
      __worktreeStatusFails: ['C:/external'],
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.getByRole('button', { name: /在工作树中新开会话/ }).click();
  const menu = page.getByRole('menu', { name: '在工作树中新开会话' });
  await expect(menu.getByRole('menuitemradio', { name: /^repo/ })).toContainText('3 处未提交改动');
  const current = menu.getByRole('menuitemradio', { name: /feat-hello/ });
  await expect(current).not.toContainText('环境未准备');
  await expect(current).toContainText('没有未提交改动');
  // A read failure stays unknown instead of claiming zero changes, and can be retried.
  const external = menu.getByRole('menuitemradio', { name: /external/ });
  await expect(external).toContainText('改动未知');
  await expect(external).toHaveAttribute('data-status', 'unknown');
  await expect(menu.getByRole('menuitem', { name: '重试状态' })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __statusReads: string[] }).__statusReads.length)).toBe(3);
  const widths = await menu.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(widths.scroll <= widths.client).toBe(true);
  await page.setViewportSize({ width: 640, height: 760 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('a failed worktree list is retried instead of shown as an empty repository', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __gitContext: { branch: 'main', commit: null, worktree: null, repository: 'repo' },
      __worktrees: [
        { name: 'repo', branch: 'main', path: 'C:/repo', current: true },
        { name: 'other', branch: 'feat-other', path: 'C:/other', current: false },
      ],
      __worktreeReadFails: true,
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.getByRole('button', { name: /在工作树中新开会话|Git 分支/ }).click();
  const menu = page.getByRole('menu', { name: '在工作树中新开会话' });
  await expect(menu.getByRole('alert')).toContainText('无法读取工作树列表');
  await expect(menu.getByRole('menuitemradio')).toHaveCount(0);
  await page.evaluate(() => { (window as unknown as { __worktreeReadFails?: boolean }).__worktreeReadFails = false; });
  await menu.getByRole('menuitem', { name: '重试读取' }).click();
  await expect(menu.getByRole('menuitemradio', { name: /feat-other/ })).toBeVisible();
});

test('removing a worktree that a running session still uses names the session', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __ledger: [{ mainCheckout: 'C:/repo', worktreePath: 'C:/work', branch: 'feat-hello', environment: 'prepared' }],
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const setup = await openWorktreeSetup(page);
  // The row says who holds the checkout before anything is attempted.
  await expect(setup.getByText('使用中：Codex')).toBeVisible();
  await setup.getByRole('button', { name: /清理 feat-hello/ }).click();
  await expect(setup.getByRole('alert')).toContainText('运行中的会话 Codex');
  await expect(page.getByRole('dialog', { name: '清理这个工作树？' })).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __cleanups?: unknown[] }).__cleanups ?? [])).toEqual([]);
  // The way out is one click: close the dialog on the session that holds the checkout.
  await setup.getByRole('button', { name: '转到会话', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '管理工作树' })).toHaveCount(0);
});
test('the worktree menu is fully usable from the keyboard', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __gitContext: { branch: 'main', commit: null, worktree: null, repository: 'repo' },
      __worktrees: [
        { name: 'repo', branch: 'main', path: 'C:/repo', current: false },
        { name: 'work', branch: 'feat-work', path: 'C:/work', current: true },
        { name: 'other', branch: 'feat-other', path: 'C:/other', current: false },
      ],
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const chip = page.getByRole('button', { name: /在工作树中新开会话/ });
  const menu = page.getByRole('menu', { name: '在工作树中新开会话' });
  const repo = menu.getByRole('menuitemradio', { name: /^repo/ });
  const other = menu.getByRole('menuitemradio', { name: /^other/ });
  // No pointer at all: an arrow key opens the menu on its first item.
  await chip.focus();
  await page.keyboard.press('ArrowDown');
  await expect(repo).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(other).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(repo).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu.getByRole('menuitem').last()).toBeFocused();
  await page.keyboard.press('Home');
  await expect(repo).toBeFocused();
  // Escape closes and puts focus back on the chip.
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(chip).toBeFocused();
  // Enter activates the focused item exactly like a click.
  await page.keyboard.press('ArrowDown');
  await expect(repo).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __launches: Array<Record<string, any>> }).__launches.at(-1))).toMatchObject({
    directory: 'C:/repo',
    worktreeIntent: 'given',
  });
  await expect(menu).toHaveCount(0);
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
  await stage.getByRole('button', { name: '专注模式（隐藏侧栏）' }).click();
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
  await expect(page.getByLabel('主导航').getByRole('tablist', { name: '会话列表' })).toHaveCount(0);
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

test('SessionRail search narrows sessions while keeping GlobalInbox visible and resets cleanly (R5)', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __twoSessions: true,
      __moreSessions: [
        { id: 's3', toolId: 'codex', projectId: null, directory: 'C:/notes', mode: 'normal', running: false, exitCode: 0, startedAt: Date.now() },
        { id: 's4', toolId: 'codex', projectId: null, directory: 'C:/logs', mode: 'normal', running: false, exitCode: 0, startedAt: Date.now() },
      ],
    });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await openWorkbench(page);
  await page.evaluate(() => (window as unknown as { __output: (text: string, id?: string) => void }).__output('\u0007', 's2'));
  // Minimal 2-tier SessionRail removes legacy status filter chips; waiting sessions surface via attention dot & GlobalInbox.
  await expect(page.locator('[data-rail-filter]')).toHaveCount(0);
  await expect(page.locator('[role="tab"][data-session-id="s2"]')).toBeVisible();
  await expect(page.locator('[data-drag-id="s2"]')).toHaveAttribute('data-attention');
  // Cross-host GlobalInbox remains visible even while railSearch filters out s2.
  await page.getByRole('searchbox', { name: '搜索会话、工具或目录…' }).fill('Codex');
  await expect(page.getByRole('tab', { name: /Claude Code/ })).toHaveCount(0);
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(1);
  await page.getByRole('button', { name: '显示全部会话', exact: true }).click();
  await expect(page.getByRole('tab', { name: /Claude Code/ })).toBeVisible();
});

test('a failed session list keeps its error and does not show zero sessions waiting', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __failSessionList: true }); });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '会话列表没有读出来' })).toBeVisible();
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /个会话等你处理/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '临时查看', exact: true })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: '临时查看', exact: true })).toHaveCount(0);
});

const resizeCount = (page: Page) => page.evaluate(() => (window as unknown as { __resizes: unknown[] }).__resizes.length);
const launchCount = (page: Page) => page.evaluate(() => ((window as unknown as { __launches?: unknown[] }).__launches ?? []).length);
const forbiddenPeekAction = /接受|丢弃|提交|拉取请求|供应商|聊天|关闭后继续运行|手机配对|云主机|浏览器点选|定时任务|布局脚本/;

test('long session titles at 640px keep the compact GlobalInbox trigger and every title-bar control apart', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await page.setViewportSize({ width: 640, height: 860 });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const toolbar = stage.getByRole('toolbar', { name: '终端操作' });
  const longTitle = '把工作台顶部待处理跳转与临时查看重新整理成不会挤压终端常用操作的紧凑分组';
  const noSidewaysScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  const barFits = () => stage.locator('header').first().evaluate((node) => node.scrollWidth <= node.clientWidth);

  await page.evaluate((title) => {
    const emit = (window as unknown as { __output: (text: string, sessionId?: string) => void }).__output;
    emit('\u001b]0;' + title + '\u0007', 's2');
    emit('\u001b]0;' + title + '（当前）\u0007', 's1');
  }, longTitle);
  await expect(stage.locator('header h2')).toContainText('（当前）');
  await page.evaluate(() => (window as unknown as { __output: (text: string, sessionId?: string) => void }).__output('\u0007', 's2'));
  const inboxBtn = toolbar.locator('[data-inbox-trigger]');
  await expect(inboxBtn).toBeVisible();
  await expect(toolbar.getByRole('button', { name: '临时查看', exact: true })).toHaveCount(0);
  expect(await noSidewaysScroll()).toBe(true);
  expect(await barFits()).toBe(true);
  // Nothing in the bar paints over another control.
  const boxes = await stage.locator('header').first().evaluate((node) => [...node.querySelectorAll('button')].filter((button) => button.offsetParent && getComputedStyle(button).visibility !== 'hidden').map((button) => { const box = button.getBoundingClientRect(); return [box.left, box.right, box.top, box.bottom]; }));
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const [a, b] = [boxes[i], boxes[j]];
    const overlap = Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > 1 && Math.min(a[3], b[3]) - Math.max(a[2], b[2]) > 1;
    expect(overlap).toBe(false);
  }
  await inboxBtn.click();
  await page.locator('[data-global-inbox] [data-inbox-item="s2"] button').first().click();
  await expect(page.locator('[data-pane-session="s2"]')).toBeVisible();
  await page.locator('[data-narrow-session-trigger]').click();
  await expect(page.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute('data-session-id', 's2');
  await page.keyboard.press('Escape');
  expect(await noSidewaysScroll()).toBe(true);
});

test('terminal appearance font stepper centers value and px on one line and updates scroll speed', async ({ page }) => {
  await openWorkbench(page);
  const appearance = await openAppearanceDialog(page);
  const fontReset = appearance.getByRole('button', { name: '重置默认字号（14px）' });
  await expect(fontReset).toHaveText('14px');
  const metrics = await fontReset.evaluate((button) => {
    const small = button.querySelector('small')!;
    const btnRect = button.getBoundingClientRect();
    const smallRect = small.getBoundingClientRect();
    return {
      overflowY: button.scrollHeight > button.clientHeight + 1,
      smallInside: smallRect.top >= btnRect.top && smallRect.bottom <= btnRect.bottom + 0.5,
      smallVisible: smallRect.width > 0 && smallRect.height > 0,
    };
  });
  expect(metrics).toEqual({ overflowY: false, smallInside: true, smallVisible: true });

  const speedGroup = appearance.getByRole('radiogroup', { name: '滚动速度' });
  await expect(speedGroup.getByRole('radio', { name: '标准', exact: true })).toHaveAttribute('aria-checked', 'true');
  await speedGroup.getByRole('radio', { name: '快速', exact: true }).click();
  await expect(speedGroup.getByRole('radio', { name: '快速', exact: true })).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => localStorage.getItem('cliora:workbench-scroll-speed'))).toBe('fast');
});

test('mouse-tracking TUI accelerates wheel scrolling into multiple atomic SGR reports', async ({ page }) => {
  await openWorkbench(page);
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
  await page.getByRole('button', { name: '快捷输入', exact: true }).click();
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

async function writeScreen(page: Page, text: string, sessionId = 's1') {
  await page.evaluate(({ text, sessionId }) => {
    // Fill the screen so the last rows (what the adapter reads) hold the new content.
    (window as unknown as { __output: (text: string, sessionId: string) => void }).__output('\x1b[2J\x1b[H' + '\r\n'.repeat(40) + text, sessionId);
  }, { text, sessionId });
}

test('a Codex approval screen needs a person and the jump returns to that session', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { __twoSessions: true }));
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const rail = page.getByRole('complementary', { name: '会话列表' });
  const codexRow = rail.locator('[data-drag-id="s1"]');
  const claudeRow = rail.locator('[data-drag-id="s2"]');
  // A CLI without screen evidence keeps the generic unknown state; nothing is invented for it.
  await expect(claudeRow).toHaveAttribute('data-task', 'unknown');
  await expect(claudeRow).toHaveAttribute('data-bucket', 'unknown');
  // Work in the other session so the Codex one is in the background when its screen changes.
  await claudeRow.getByRole('tab').click();
  await writeScreen(page, approvalScreen);
  await expect(codexRow).toHaveAttribute('data-task', 'needsYou');
  const inboxBtn = page.locator('[data-inbox-trigger]');
  await expect(inboxBtn).toHaveCount(1);
  await inboxBtn.click();
  await page.locator('[data-global-inbox] [data-inbox-item="s1"] button').first().click();
  await expect(rail.locator('[data-drag-id="s1"] [role="tab"]')).toHaveAttribute('aria-selected', 'true');
  // The jump only locates the task; it never answers the prompt for the user.
  expect(await page.evaluate(() => (window as unknown as { __writes: string[] }).__writes)).toEqual([]);
});

test('an idle Codex prompt is unknown instead of a finished round', async ({ page }) => {
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await writeScreen(page, ['Worked for 1m 20s', '', '\u203a Ask Codex to do anything', '', 'gpt-6 \u00b7 cliora', '  ? for shortcuts'].join('\r\n'));
  const rail = page.getByRole('complementary', { name: '会话列表' });
  const row = rail.locator('[data-drag-id="s1"]');
  // The composer is recognized, so the row is not working; no delivery exists, so it is not a review.
  await expect(row).toHaveAttribute('data-task', 'unknown');
  await expect(row).toHaveAttribute('data-bucket', 'unknown');
  await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
});

test('a running row stays anchored in its project group while its output starts and pauses', async ({ page }) => {
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const rail = page.getByRole('complementary', { name: '会话列表' });
  const activeGroup = rail.locator('[data-group]:not([data-group="collapsed"]):not([data-group="ended"])');
  const inRunning = activeGroup.locator('[data-drag-id="s1"]');
  await expect(inRunning).toHaveCount(1);
  const initialGroup = await inRunning.getAttribute('data-drag-group');
  expect(initialGroup).toBeTruthy();
  for (let round = 0; round < 2; round += 1) {
    await page.evaluate((index) => (window as unknown as { __output: (text: string, id?: string) => void }).__output(`tick ${index}\r\n`, 's1'), round);
    await expect(inRunning).toHaveCount(1);
    // The live mark clears after a quiet pause; the row stays anchored in its project group.
    const tone = inRunning.locator('[data-rail-icon]');
    await expect(tone).toHaveAttribute('data-tone', 'live');
    await expect(tone).not.toHaveAttribute('data-tone', 'live');
    await expect(inRunning).toHaveAttribute('data-drag-group', initialGroup!);
  }
});

test('Shift+F10 and the ContextMenu key open the same menus from the keyboard', async ({ page }) => {
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const rail = page.getByRole('complementary', { name: '会话列表' });
  const rowTab = rail.locator('[data-session-id="s1"]');

  // 会话行有标准键盘入口：焦点落在第一个菜单项，Escape 回到这一行。
  await rowTab.click();
  // 选中会话后终端在激活帧里取得焦点；等它落定再把焦点移回会话行，避免按键被终端吃掉。
  await expect(page.getByRole('region', { name: '当前会话' }).locator('.xterm-helper-textarea')).toBeFocused();
  await rowTab.focus();
  await page.keyboard.press('Shift+F10');
  const rowMenu = page.getByRole('menu', { name: 'Codex 会话操作' });
  await expect(rowMenu).toBeVisible();
  const firstRowItem = rowMenu.getByRole('menuitem', { name: '置顶' }).first();
  await expect(firstRowItem).toBeFocused();
  await page.waitForTimeout(250);
  await expect(firstRowItem).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rowMenu).toHaveCount(0);
  await expect(rowTab).toBeFocused();

  // 终端聚焦时 ContextMenu 键打开同一份终端菜单，按键不写进运行中的 CLI。
  const textarea = page.locator('.xterm-helper-textarea:visible');
  await textarea.focus();
  await resetWrites(page);
  await page.keyboard.press('ContextMenu');
  const taskMenu = page.getByRole('menu', { name: '终端操作' });
  await expect(taskMenu).toBeVisible();
  await page.waitForTimeout(250);
  await expect(taskMenu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(taskMenu).toHaveCount(0);
  await expect(textarea).toBeFocused();
  expect(await writes(page)).toEqual([]);
});

test('an inherited workspace that is gone is named instead of replaced', async ({ page }) => {
  await page.addInitScript(() => {
    const project = { id: 'p1', name: 'Shop', path: 'C:/shop', available: true, preferredTool: null, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {}, workspaceBacked: false };
    // The first list read fails, so the retry is a real reload of every list the workbench holds.
    Object.assign(window, { __projects: [project], __failSessionList: true });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('会话列表没有读出来');
  await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
  const launcher = page.locator('[data-workbench-launcher]');
  await launcher.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /Shop/ }).click();
  // The project disappears while the workbench stays mounted; the launcher keeps its own value.
  await page.evaluate(() => {
    (window as unknown as { __failSessionList: boolean }).__failSessionList = false;
    // A new array, so the re-read is a new value rather than the one already in state.
    (window as unknown as { __projects: unknown[] }).__projects = [];
  });
  await page.getByRole('button', { name: '重试', exact: true }).click();
  const notice = page.locator('[data-workspace-unavailable]');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('上次选择的位置已不可用');
  await expect(notice).toContainText('Shop');
  // The launch stops and names the choice that needs fixing; it never picks another folder.
  await expect(launcher.locator('[data-launcher-submit]')).toBeDisabled();
});



/** One PTY chunk for a session, exactly as an output event delivers it. */
async function sendPtyText(page: Page, text: string, sessionId = 's1') {
  await page.evaluate((payload) => (window as unknown as { __output: (text: string, sessionId: string) => void }).__output(payload.text, payload.sessionId), { text, sessionId });
}

/** `rgb:ffff/0000/0000`, `rgb:ff/00/00` and `rgb:fff/000/000` all become `#ff0000`. */
function hexFromReply(reply: string): string | null {
  const match = reply.match(/rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i);
  if (!match) return null;
  const channel = (value: string) => (value.length >= 2 ? value.slice(0, 2) : value.padStart(2, '0')).toLowerCase();
  return `#${channel(match[1])}${channel(match[2])}${channel(match[3])}`;
}

/** Ask the real xterm palette for one slot and read back the single reply the CLI would receive. */
async function paletteHex(page: Page, sequence: string, marker: string): Promise<string | null> {
  await resetWrites(page);
  await sendPtyText(page, sequence);
  await expect.poll(async () => (await writes(page)).filter((text) => text.includes(marker)).length).toBe(1);
  const reply = (await writes(page)).find((text) => text.includes(marker)) ?? '';
  return hexFromReply(reply);
}

test.describe('terminal command phases, progress and colours', () => {
  test('OSC 7501 reuses the task status in the stage and rail', async ({ page }) => {
    await openWorkbench(page);
    const stage = page.getByRole('region', { name: '当前会话' });
    const stageIcon = stage.locator('[data-stage-icon]');
    const meta = page.locator('[data-session-id="s1"]').first().locator('[data-task]');
    await resetWrites(page);
    await sendPtyText(page, '\x1b]7501;?\x07');
    await expect.poll(() => writes(page)).toContain('\x1b]7501;?\x1b\\');
    await sendPtyText(page, '\x1b]7501;state=working:id=task:progress=35\x1b\\');
    await expect(stageIcon).toHaveAttribute('data-tone', 'live');
    await expect(stageIcon).toHaveAttribute('title', /正在输出/);
    await expect(meta).toHaveAttribute('data-task', 'working');
    await sendPtyText(page, '\x1b]7501;state=blocked:kind=permission:id=task/input\x07');
    await expect(stageIcon).toHaveAttribute('data-tone', 'bell');
    await expect(stageIcon).toHaveAttribute('title', /等待批准/);
    await expect(meta).toHaveAttribute('data-task', 'needsYou');
    await expect(meta).not.toHaveAttribute('data-command', /./);
    await sendPtyText(page, '\x1b]7501;state=clear:id=task\x07\x1b]7501;state=idle\x07');
    await expect(stageIcon).toHaveAttribute('data-tone', 'idle');
    await expect(stageIcon).toHaveAttribute('title', /等待输入/);
    await expect(meta).toHaveAttribute('data-task', 'unknown');
  });

  test('OSC 133 fills the status slot with a failed command without changing the task state', async ({ page }) => {
    await openWorkbench(page);
    const stage = page.getByRole('region', { name: '当前会话' });
    const row = page.locator('[data-session-id="s1"]').first();
    const stageIcon = stage.locator('[data-stage-icon]');
    // The rail row's own state slot: the visible wording, not the assistive summary beside it.
    const meta = row.locator('[data-task]');
    // The marks arrive as separate chunks, the way a shell writes them.
    await sendPtyText(page, '\x1b]133;A\x07$ ');
    await sendPtyText(page, '\x1b]133;B\x07');
    await sendPtyText(page, 'make test\r\n\x1b]133;C\x07');
    // The command phase takes the status slot itself, with the icon that belongs to it.
    await expect(stageIcon.locator('[data-activity-icon="live"]')).toHaveCount(1);
    await expect(meta).toHaveAttribute('data-command', 'running');
    await expect(meta).toContainText('命令执行中');
    await sendPtyText(page, 'boom\r\n\x1b]133;D;1\x07');
    await expect(stageIcon.locator('[data-activity-icon="error"]')).toHaveCount(1);
    await expect(meta).toHaveAttribute('data-command', 'failed');
    await expect(meta).toContainText('命令退出码 1');
    await expect(meta).not.toContainText('等待输入');
    // The task state behind the command is unchanged.
    await expect(meta).toHaveAttribute('data-task', /^(working|unknown)$/);
    // A real shell prompts again immediately after D, so the failure has to survive it: the result
    // belongs to the prompt that follows, not to the command that already ended.
    await sendPtyText(page, '\x1b]133;A\x07$ ');
    await expect(stageIcon.locator('[data-activity-icon="error"]')).toHaveCount(1);
    await expect(meta).toHaveAttribute('data-command', 'failed');
    await expect(meta).toContainText('命令退出码 1');
    await expect(meta).toHaveAttribute('data-task', /^(working|unknown)$/);
    // A shell commonly prints B in the same breath; that must not erase the result either.
    await sendPtyText(page, '\x1b]133;B\x07');
    await expect(meta).toHaveAttribute('data-command', 'failed');
    await expect(meta).toContainText('命令退出码 1');
    // The next command, not the prompt, retires the old result.
    await sendPtyText(page, 'make test\r\n\x1b]133;C\x07');
    await expect(stageIcon.locator('[data-activity-icon="live"]')).toHaveCount(1);
    await expect(meta).toHaveAttribute('data-command', 'running');
    await expect(meta).toContainText('命令执行中');
    // A prompt after that has no result to show, so the status slot returns to the task state.
    await sendPtyText(page, '\x1b]133;A\x07$ ');
    await expect(meta).not.toHaveAttribute('data-command', /./);
    await expect(stageIcon).toHaveAttribute('title', /等待输入/);
    // An input line that never executed and an orphan end marker record nothing.
    await sendPtyText(page, '\x1b]133;B\x07typed\x1b]133;D;0\x07');
    await expect(meta).not.toHaveAttribute('data-command', /./);
    await sendPtyText(page, '\x1b]133;D;0\x07');
    await expect(meta).not.toHaveAttribute('data-command', /./);
  });

  test('OSC 9;4 progress fills the status slot with its own wording and icon', async ({ page }) => {
    await openWorkbench(page);
    const stage = page.getByRole('region', { name: '当前会话' });
    const row = page.locator('[data-session-id="s1"]').first();
    const stageIcon = stage.locator('[data-stage-icon]');
    const meta = row.locator('[data-task]');
    await sendPtyText(page, '\x1b]9;4;1;35\x07');
    await expect(stageIcon.locator('[data-activity-icon="live"]')).toHaveCount(1);
    await expect(meta).toHaveAttribute('data-command', 'progress');
    await expect(meta).toContainText('进度 35%');
    await sendPtyText(page, '\x1b]9;4;3\x07');
    await expect(stageIcon.locator('[data-activity-icon="live"]')).toHaveCount(1);
    await expect(meta).toHaveAttribute('data-command', 'indeterminate');
    await expect(meta).toContainText('进度进行中');
    await sendPtyText(page, '\x1b]9;4;4;90\x07');
    await expect(meta).toHaveAttribute('data-command', 'warning');
    await expect(meta).toContainText('进度警告');
    // A program warning gets its own amber triangle, never the bell that means "needs you" — on
    // the CLI icon's own dot and the rail row alike.
    await expect(stageIcon.locator('[data-activity-icon="warning"]')).toHaveCount(1);
    await expect(row.locator('[data-rail-icon] [data-activity-icon="warning"]')).toHaveCount(1);
    await sendPtyText(page, '\x1b]9;4;2;40\x07');
    await expect(meta).toHaveAttribute('data-command', 'error');
    await expect(meta).toContainText('进度错误');
    await expect(stageIcon.locator('[data-activity-icon="error"]')).toHaveCount(1);
    // Unknown states, out-of-range percentages and plain OSC 9 notifications change nothing.
    for (const bad of ['\x1b]9;4;7\x07', '\x1b]9;4;1;250\x07', '\x1b]9;4;1\x07', '\x1b]9;Build finished\x07', '\x1b]9;4;1;abc\x07']) await sendPtyText(page, bad);
    await expect(meta).toContainText('进度错误');
    // Progress describes the program: once its output goes quiet the task state is still the
    // session's own, and the bar is still the program's.
    await expect(stageIcon).toHaveAttribute('title', /等待输入/);
    await expect(meta).toContainText('进度错误');
    await sendPtyText(page, '\x1b]9;4;0\x07');
    await expect(meta).not.toHaveAttribute('data-command', /./);
    await expect(stageIcon).toHaveAttribute('data-tone', 'idle');
  });

  test('two split sessions keep their own command phase and progress', async ({ page }) => {
    await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
    await openWorkbench(page);
    const stage = page.getByRole('region', { name: '当前会话' });
    await toggleSplitViaStageMenu(page);
    const codexRow = page.locator('[data-session-id="s1"]').first();
    const claudeRow = page.locator('[data-session-id="s2"]').first();
    await sendPtyText(page, '\x1b]133;A\x07\x1b]133;B\x07\x1b]133;C\x07\x1b]133;D;2\x07', 's1');
    await sendPtyText(page, '\x1b]9;4;1;60\x07', 's2');
    await expect(codexRow.locator('[data-task]')).toHaveAttribute('data-command', 'failed');
    await expect(codexRow.locator('[data-task]')).toContainText('命令退出码 2');
    await expect(codexRow.locator('[data-rail-icon] [data-activity-icon="error"]')).toHaveCount(1);
    await expect(claudeRow.locator('[data-task]')).toHaveAttribute('data-command', 'progress');
    await expect(claudeRow.locator('[data-task]')).toContainText('进度 60%');
    await expect(claudeRow.locator('[data-rail-icon] [data-activity-icon="live"]')).toHaveCount(1);
    // The stage icon and each split pane header speak for their own session, not their neighbour.
    await expect(stage.locator('[data-stage-icon] [data-activity-icon="error"]')).toHaveCount(1);
    await expect(stage.locator('[class*="paneStatus"][data-command="failed"]')).toHaveText('命令退出码 2');
    await expect(stage.locator('[class*="paneStatus"][data-command="progress"]')).toHaveText('进度 60%');
    // A prompt of its own keeps the failure; a clean command in that pane is what clears it, and the
    // neighbour is untouched either way.
    await sendPtyText(page, '\x1b]133;A\x07\x1b]133;B\x07', 's1');
    await expect(codexRow.locator('[data-task]')).toContainText('命令退出码 2');
    await expect(claudeRow.locator('[data-task]')).toContainText('进度 60%');
    await sendPtyText(page, '\x1b]133;C\x07\x1b]133;D;0\x07\x1b]133;A\x07', 's1');
    await expect(codexRow.locator('[data-task]')).not.toHaveAttribute('data-command', /./);
    await expect(claudeRow.locator('[data-task]')).toContainText('进度 60%');
  });

  test('restored history rebuilds its command state without repeating clipboard, bell or palette queries', freshPage('clipboard permissions'), async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.addInitScript(() => {
      // A copy, a bell, a mixed palette sequence and a finished failing command, all in history. The
      // restored screen ends on the prompt the shell printed after that command, exactly as a real
      // capture does, so the result has to come back through the A that follows it.
      const history = 'codex-ready\r\n\x1b]133;A\x07\x1b]133;B\x07$ make\x1b]133;C\x07boom\r\n\x1b]133;D;1\x07'
        + '\x1b]9;4;2;40\x07\x1b]52;c;cmVwbGF5ZWQ=\x07\x07\x1b]4;1;?;2;#ff0000\x07> \x1b]133;A\x07';
      const bytes = new TextEncoder().encode(history);
      Object.assign(window, {
        __oldSessions: true,
        __replayOverride: { dataBase64: btoa(String.fromCharCode(...bytes)), endOffset: bytes.length, cols: 120, rows: 30 },
      });
    });
    // The clipboard is shared with the host, so the check starts from a value this test owns.
    await page.goto('/');
    await page.evaluate(() => navigator.clipboard.writeText('cliora-replay-sentinel'));
    await openWorkbench(page);
    const stage = page.getByRole('region', { name: '当前会话' });
    const meta = page.locator('[data-session-id="s1"]').first().locator('[data-task]');
    // Known state is rebuilt: the program had reported an error and the command had failed.
    await expect(stage.locator('[data-stage-icon] [data-activity-icon="error"]')).toHaveCount(1);
    await expect(meta).toHaveAttribute('data-command', 'error');
    await expect(meta).toContainText('进度错误');
    // A replayed copy does not touch the clipboard, and a replayed bell does not ring again.
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('cliora-replay-sentinel');
    await expect(page.getByRole('tab', { name: /Codex/ }).first().locator('[data-activity-icon="bell"]')).toHaveCount(0);
    // The historical palette query never reached the PTY.
    expect((await writes(page)).filter((text) => text.includes(']4;'))).toEqual([]);
    // A live query is answered once, with the colour the history set.
    expect(await paletteHex(page, '\x1b]4;2;?\x07', ']4;2;')).toBe('#ff0000');
    // Clearing the program's bar reveals the command result the history recorded.
    await sendPtyText(page, '\x1b]9;4;0\x07');
    await expect(meta).toHaveAttribute('data-command', 'failed');
    await expect(meta).toContainText('命令退出码 1');
  });

  test('a live OSC 4 with settings and queries applies each item and answers once', async ({ page }) => {
    await openWorkbench(page);
    await resetWrites(page);
    await sendPtyText(page, '\x1b]4;1;#00ff00;2;?\x07');
    // Only the queried slot is answered; the setting produces no reply of its own.
    await expect.poll(async () => (await writes(page)).filter((text) => text.includes(']4;2;')).length).toBe(1);
    expect((await writes(page)).join('')).not.toContain(']4;1;rgb');
    expect(await paletteHex(page, '\x1b]4;1;?\x07', ']4;1;')).toBe('#00ff00');
    // A single-slot reset only moves that slot back to the current theme baseline.
    await sendPtyText(page, '\x1b]104;1\x07');
    expect(await paletteHex(page, '\x1b]4;1;?\x07', ']4;1;')).not.toBe('#00ff00');
    // Default foreground and background queries still work.
    await resetWrites(page);
    await sendPtyText(page, '\x1b]11;?\x07');
    await expect.poll(async () => (await writes(page)).filter((text) => text.includes(']11;rgb:')).length).toBe(1);
    await resetWrites(page);
    await sendPtyText(page, '\x1b]10;?\x07');
    await expect.poll(async () => (await writes(page)).filter((text) => text.includes(']10;rgb:')).length).toBe(1);
  });

  test('switching the terminal theme moves the reset baseline of every instance', async ({ page }) => {
    await openWorkbench(page);
    const stage = page.getByRole('region', { name: '当前会话' });
    const lightDefault = await paletteHex(page, '\x1b]4;3;?\x07', ']4;3;');
    await sendPtyText(page, '\x1b]4;3;#123456\x07');
    expect(await paletteHex(page, '\x1b]4;3;?\x07', ']4;3;')).toBe('#123456');
    // The user picks the dark terminal palette: it becomes the default colour and reset baseline.
    const appearance = await openAppearanceDialog(page);
    await appearance.locator('[data-theme-choice="dark"]').click();
    await page.keyboard.press('Escape');
    const darkDefault = await paletteHex(page, '\x1b]4;3;?\x07', ']4;3;');
    expect(darkDefault).not.toBe('#123456');
    expect(darkDefault).not.toBe(lightDefault);
    // Setting a colour still applies at once, and resetting returns to the new baseline.
    await sendPtyText(page, '\x1b]4;3;#00ff00\x07');
    expect(await paletteHex(page, '\x1b]4;3;?\x07', ']4;3;')).toBe('#00ff00');
    await sendPtyText(page, '\x1b]104;3\x07');
    expect(await paletteHex(page, '\x1b]4;3;?\x07', ']4;3;')).toBe(darkDefault);
  });

  test('a BEL terminator does not ring, while a real bell still does', async ({ page }) => {
    await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
    await openWorkbench(page);
    const bell = page.getByRole('tab', { name: /Claude Code/ }).locator('[data-activity-icon="bell"]');
    await sendPtyText(page, '\x1b]0;a title\x07\x1b]133;A\x07\x1b]9;4;1;10\x07\x1b]4;1;?\x07', 's2');
    await expect(bell).toHaveCount(0);
    // The same bytes with a real bell still ask for a look, so the check above is meaningful.
    await sendPtyText(page, '\x07', 's2');
    await expect(bell).toHaveCount(1);
  });

  test('a command fact never hides a session that needs a person', async ({ page }) => {
    await openWorkbench(page);
    const stage = page.getByRole('region', { name: '当前会话' });
    const row = page.locator('[data-session-id="s1"]').first();
    const rowOuter = page.locator('[data-drag-id="s1"]');
    const stageIcon = stage.locator('[data-stage-icon]');
    // The selected session ignores its own bell while the window has focus; ask for one as an
    // unfocused window would, so the task state is a real "needs you".
    await page.evaluate(() => { document.hasFocus = () => false; });
    await sendPtyText(page, '\x07');
    await expect(rowOuter).toHaveAttribute('data-task', 'needsYou');
    await expect(stageIcon).toHaveAttribute('data-tone', 'bell');
    await sendPtyText(page, '\x1b]9;4;1;35\x07');
    // Waiting for a person outranks the program's own report on both surfaces.
    await expect(rowOuter).toHaveAttribute('data-task', 'needsYou');
    await expect(stageIcon).toHaveAttribute('data-tone', 'bell');
    await expect(stageIcon).toHaveAttribute('title', /待处理/);
    await expect(row.locator('[data-task]')).not.toHaveAttribute('data-command', /./);
    // The command fact stays readable where it does not compete with the task state.
    await expect(row).toHaveAttribute('title', /进度 35%/);
  });
});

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
  await textarea.fill('draft-kept-on-collapse');
  await textarea.press('Escape');
  await expect(composer).toHaveCount(0);
  const trigger = stage.getByRole('button', { name: '快捷输入', exact: true });
  await expect(trigger).toHaveAttribute('data-has-draft', 'true');
  await trigger.click();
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

test('OSC progress bar, narrow/split status retention, auto-dismissing floating notice, and compact ended bar labels', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await page.setViewportSize({ width: 1280, height: 760 });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });

  // Inject deterministic OSC 9;4 progress on s1 -> top thin progress bar reflects 64%.
  await page.evaluate(() => {
    (window as unknown as { __output: (t: string, id?: string) => void }).__output('\x1b]9;4;1;64\x07', 's1');
  });
  const progressBar = stage.locator('[data-terminal-progress="normal"]');
  await expect(progressBar).toHaveAttribute('data-progress-percent', '64');
  await expect(progressBar).toHaveCSS('height', '2px');

  // Split view shows short command status directly inside each pane header.
  await toggleSplitViaStageMenu(page);
  await page.evaluate(() => {
    (window as unknown as { __output: (t: string, id?: string) => void }).__output('\x1b]133;A\x07\x1b]133;B\x07\x1b]133;C\x07\x1b]133;D;2\x07', 's2');
  });
  await expect(page.locator('[data-pane-session="s1"] [class*="paneHead"]')).toContainText('进度 64%');
  await expect(page.locator('[data-pane-session="s2"] [class*="paneHead"]')).toContainText('命令退出码 2');
  await toggleSplitViaStageMenu(page);

  // At 720px narrow width (data-narrow), stage icon carries the progress state while the thin progress bar stays visible.
  await page.setViewportSize({ width: 720, height: 760 });
  await expect(workbenchRoot(page)).toHaveAttribute('data-narrow', 'true');
  const stageIcon = stage.locator('[data-stage-icon]');
  await expect(stageIcon).toHaveAttribute('data-tone', 'live');
  await expect(progressBar).toBeVisible();

  // When BEL triggers needsYou while OSC 9;4 progress is active, commandReplacesTask clears data-command
  // and the stage icon switches to bell tone.
  await page.evaluate(() => {
    document.hasFocus = () => false;
    (window as unknown as { __output: (t: string, id?: string) => void }).__output('\u0007', 's1');
  });
  await expect(stageIcon).toHaveAttribute('data-tone', 'bell');
  await expect(stageIcon).toHaveAttribute('title', /待处理/);
  await page.evaluate(() => { document.hasFocus = () => true; });

  // Wait for narrow-layout refit to settle before measuring terminal height.
  const screenEl = page.locator('[data-pane-session="s1"] .xterm-screen');
  let settledHeight = -1;
  await expect.poll(async () => {
    const next = Math.round((await screenEl.boundingBox())?.height ?? 0);
    const stable = next > 0 && next === settledHeight;
    settledHeight = next;
    return stable;
  }, { intervals: [120] }).toBe(true);
  const canvasHeightBefore = (await screenEl.boundingBox())!.height;
  await page.keyboard.press('Control+Shift+D');
  const notice = page.locator('[data-workbench-notice]');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('窗口太窄，暂时无法分屏');
  const canvasHeightDuring = (await screenEl.boundingBox())!.height;
  expect(Math.abs(canvasHeightDuring - canvasHeightBefore)).toBeLessThanOrEqual(1);
  // Auto-dismisses without manual click.
  // Notice floats above terminal without resizing canvas.

  // Compact width (<=620px) ended bar clearly distinguishes Resume and Restart labels alongside exit code,
  // and the non-zero exit error reflects on stage icon and exit code badge.
  await page.setViewportSize({ width: 580, height: 760 });
  await page.evaluate(() => {
    (window as unknown as { __exit: (code: number, id?: string) => void }).__exit(3, 's1');
  });
  await expect(stageIcon).toHaveAttribute('data-tone', 'error');
  await expect(stage.locator('header').first()).toContainText('退出码 3');
  const endedBar = page.locator('[data-pane-session="s1"] [class*="endedBar"]');
  await expect(endedBar).toBeVisible();
  await expect(endedBar).toContainText('退出码 3');
  const resumeBtn = endedBar.getByRole('button', { name: '恢复会话', exact: true });
  const restartBtn = endedBar.getByRole('button', { name: '重新启动', exact: true });
  await expect(resumeBtn.locator('[class*="endedRestartShort"]')).toBeVisible();
  await expect(resumeBtn.locator('[class*="endedRestartShort"]')).toHaveText('恢复');
  await expect(restartBtn.locator('[class*="endedRestartShort"]')).toBeVisible();
  await expect(restartBtn.locator('[class*="endedRestartShort"]')).toHaveText('重启');
});

test('Alt+Arrow no longer switches sessions, shortcuts panel filters by session kind, and appearance sound uses bell icon', async ({ page }) => {
  await page.addInitScript(() => { Object.assign(window, { __twoSessions: true }); });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const selectedTab = page.locator('[role="tab"][aria-selected="true"]');
  await expect(selectedTab).toContainText('Codex');

  // Alt+ArrowUp / Alt+ArrowDown must NOT hijack session switching; Ctrl+Tab switches sessions.
  await page.locator('.xterm-helper-textarea:visible').focus();
  await page.keyboard.press('Alt+ArrowDown');
  await page.keyboard.press('Alt+ArrowUp');
  await expect(selectedTab).toContainText('Codex');
  await page.keyboard.press('Control+Tab');
  await expect(selectedTab).toContainText('Claude Code');

  // Terminal session shortcuts panel shows terminal group (with Esc and Ctrl+C) and hides ACP conversation group.
  const shortcuts = await openShortcutsDialog(page);
  await expect(shortcuts.getByRole('heading', { name: '终端', exact: true })).toBeVisible();
  await expect(shortcuts.getByRole('heading', { name: '对话', exact: true })).toHaveCount(0);
  await expect(shortcuts).toContainText('关闭查找、面板或预览');
  await expect(shortcuts).toContainText('发送中断信号');
  await page.keyboard.press('Escape');
  await expect(shortcuts).toHaveCount(0);

  // Appearance panel exposes sound switch cleanly.
  const appearance = await openAppearanceDialog(page);
  await expect(appearance.getByRole('switch', { name: '提示音', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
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
  await paneS1.locator('[data-pane-swap]').click();
  await expect.poll(async () => (await paneS2.boundingBox())!.x).toBeLessThan((await paneS1.boundingBox())!.x);
  // Focused session identity remains s1 after swapping.
  await expect(paneS1).toHaveAttribute('data-focused', 'true');
});

test('WorkbenchLauncher advanced modal previews worktree base, preserves edited branch/prepare drafts when closed, and launches cleanly', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __projects: [{ id: 'p1', name: 'Shop', path: 'C:/repos/shop', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }],
      __basePreview: { kind: 'default', reference: 'origin/develop', commit: 'c0ffee1c0ffee1c0ffee1c0ffee1c0ffee1c0ff', shortCommit: 'c0ffee1', available: true },
    });
  });
  await openWorkbench(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await launcher.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /Shop/ }).click();
  await launcher.getByRole('radiogroup', { name: '启动位置', exact: true }).getByRole('radio', { name: /Worktree/ }).click();

  const advanced = launcher.locator('[data-launcher-advanced]');
  await expect(advanced).toHaveAttribute('aria-expanded', 'false');
  await advanced.click();
  const drawer = page.locator('[data-launcher-advanced-drawer]');
  await expect(drawer).toBeVisible();

  const baseTrigger = drawer.locator('[data-launcher-base]');
  await expect(baseTrigger).toHaveAttribute('data-value', 'origin/develop');
  const branchTrigger = drawer.locator('[data-launcher-branch]');
  const prepareInput = drawer.getByRole('textbox', { name: /准备命令/ });
  await branchTrigger.click();
  await page.locator('[data-select-panel] input').fill('feature/checkout');
  await page.locator('[data-select-panel] input').press('Enter');
  await prepareInput.fill('npm ci');

  // Closing and reopening preserves edited drafts and shows the active advanced count dot.
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(advanced.locator('[data-advanced-count]')).toBeVisible();
  await advanced.click();
  await expect(branchTrigger).toHaveAttribute('data-value', 'feature/checkout');
  await expect(prepareInput).toHaveValue('npm ci');
  await page.keyboard.press('Escape');

  await launcher.locator('[data-launcher-submit]').click();
  await expect.poll(() => page.evaluate(() => ((window as unknown as { __launches?: unknown[] }).__launches ?? []).length)).toBe(1);
});

test('WorkbenchLauncher surfaces blocking worktree alert inline and toggles resumeLatest switch cleanly', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __emptySessions: true,
      __worktreeLaunch: 'worktree',
      __resumeLatestAvailable: true,
      __projects: [{ id: 'p1', name: 'Shop', path: 'C:/repos/shop', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }],
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();

  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  const missingAlert = launcher.locator('[data-worktree-alert="missing-folder"]');
  await expect(missingAlert).toBeVisible();
  await expect(missingAlert).toContainText('先在“工作目录”里选择项目或文件夹');

  // Opening advanced options exposes the resumeLatest switch.
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = page.locator('[data-launcher-advanced-drawer]');
  await expect(drawer).toBeVisible();
  const resumeSwitch = drawer.getByRole('switch');
  await expect(resumeSwitch).toBeVisible();
  await resumeSwitch.check();
  await page.keyboard.press('Escape');
  await expect(launcher.locator('[data-launcher-advanced] [data-advanced-count]')).toBeVisible();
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
