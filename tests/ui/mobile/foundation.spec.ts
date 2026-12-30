import type { CDPSession, Page } from '@playwright/test';
import { baseUrl, closeSheet, expect, installBridge, openPairedPwa, test } from './fixtures';

/* What every screen relies on: routes, sheets, colors. */

test.use({ hasTouch: true });

async function swipe(page: Page, from: [number, number], to: [number, number]) {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  const point = (x: number, y: number) => [{ x, y }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(...from) });
  for (let step = 1; step <= 8; step += 1) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: point(from[0] + ((to[0] - from[0]) * step) / 8, from[1] + ((to[1] - from[1]) * step) / 8),
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('a new session is a page: back and the edge swipe return to where it was opened', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  const newChat = page.getByTestId('new-chat-sheet');
  const home = page.getByTestId('home-screen');

  await page.getByTestId('home-new-chat-fab').click();
  await expect(newChat).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(home).toHaveCount(0);
  await page.goBack();
  await expect(home).toBeVisible();
  await expect(newChat).toHaveCount(0);

  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-prompt-input').fill('Still here');
  await swipe(page, [6, 420], [260, 424]);
  await expect(home).toBeVisible();

  // A saved session is resumed from the search, so Back leads there, one level at a time.
  await page.getByTestId('home-more-btn').click();
  await page.getByTestId('home-more-btn-search').click();
  await page.getByTestId('search-input').fill('Authz');
  await page.getByTestId('history-item-hist-1').click();
  await page.getByTestId('history-restore-btn').click();
  await expect(page.getByTestId('new-chat-resume-banner')).toBeVisible();
  await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('Still here');
  await page.getByTestId('new-chat-back-btn').click();
  await expect(page.getByTestId('search-screen')).toBeVisible();
  await expect(page.getByTestId('search-input')).toHaveValue('Authz');
  await page.goBack();
  await expect(home).toBeVisible();
});

test('Back leaves the folder picker before it leaves the new session', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-project').click();
  await page.getByRole('button', { name: '浏览文件夹' }).click();
  await expect(page.getByRole('heading', { name: '浏览文件夹' })).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('new-chat-places')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('new-chat-submit-btn')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('home-screen')).toBeVisible();
});

test('a tapped notification leaves the new session and opens its conversation, on another host too', async ({ page }) => {
  await installBridge(page);
  await page.goto(baseUrl);
  const tap = (hostId: string) => page.evaluate((id) => (window as any).__MOBILE_TEST__.tapNotification({
    hostId: id, sessionId: 'acp-main', sessionKind: 'acp', kind: 'approval',
  }), hostId);
  for (const host of ['host-studio', 'host-macmini']) {
    await page.getByTestId('home-new-chat-fab').click();
    await expect(page.getByTestId('new-chat-sheet')).toBeVisible();
    await tap(host);
    await expect(page.getByTestId('chat-screen')).toBeVisible();
    await expect(page.getByTestId('new-chat-sheet')).toHaveCount(0);
    await page.goBack();
    await expect(page.getByTestId('home-screen')).toBeVisible();
  }
});

test('beside the wide list a new session returns to the open conversation, and to home after a host switch', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await page.getByTestId('home-new-chat-fab').click();
  await expect(page.getByTestId('new-chat-sheet')).toBeVisible();
  await expect(page.getByTestId('chat-screen')).toHaveCount(0);
  await expect(page.getByTestId('wide-left-rail')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('chat-screen')).toBeVisible();

  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-host-macmini').click();
  await expect(page.getByTestId('new-chat-sheet')).toBeVisible();
  await page.getByTestId('new-chat-back-btn').click();
  await expect(page.getByTestId('wide-empty-canvas')).toBeVisible();
});

test('a sheet closes by tap beside it, swipe, Back, Escape and a visible close button with keyboard focus containment', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  const sheet = page.getByTestId('host-switcher-sheet');
  const open = async () => {
    await page.getByTestId('host-switcher-pill').click();
    await expect(sheet).toBeVisible();
  };

  await open();
  await page.mouse.click(195, 60);
  await expect(sheet).toHaveCount(0);

  await open();
  const top = await sheet.locator('[data-sheet-drag-handle]').first().boundingBox();
  await swipe(page, [195, top!.y + 8], [195, top!.y + 180]);
  await expect(sheet).toHaveCount(0);

  await open();
  await page.goBack();
  await expect(sheet).toHaveCount(0);

  await open();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  await open();
  const close = sheet.getByRole('button', { name: '关闭' });
  await expect(close).toBeInViewport();
  await expect(close).toHaveCSS('clip-path', 'none');
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(sheet.locator('button:enabled').last()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  const box = await close.boundingBox();
  expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
  await closeSheet(page, 'host-switcher-sheet');
  await expect(page.getByTestId('host-switcher-pill')).toBeFocused();
});

test('a sheet stays above the keyboard and has neither blur nor a line under its title', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', mockVisualViewport: true });
  await page.goto(baseUrl);
  await page.getByTestId('host-switcher-pill').click();
  const sheet = page.getByTestId('host-switcher-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveCSS('backdrop-filter', 'none');
  await expect(sheet.locator('[data-sheet-drag-handle]').nth(1)).toHaveCSS('border-bottom-width', '0px');
  const bottom = () => sheet.locator('> div').evaluate((el) => el.getBoundingClientRect().bottom);
  // The sheet slides in; measure where it comes to rest.
  await expect.poll(bottom).toBe(844);
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(500, 40));
  await expect.poll(bottom).toBe(540);
});

test('online is green and the accent is cobalt in both themes, and the browser bar follows', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  for (const [theme, live, accent, bar] of [
    ['light', 'rgb(14, 159, 110)', 'rgb(59, 91, 219)', '#f3f5f9'],
    ['dark', 'rgb(52, 211, 153)', 'rgb(127, 160, 255)', '#0e1118'],
  ]) {
    await page.goto(`${baseUrl}/?theme=${theme}`);
    await expect(page.getByTestId('host-switcher-pill').locator('span').first()).toHaveCSS('background-color', live);
    await expect(page.getByTestId('home-new-chat-fab')).toHaveCSS('background-color', accent);
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', bar);
    await expect(page.locator('body')).toHaveCSS('font-size', '15px');
  }
});

test('the web companion opens a new session over the real transport and comes back', async ({ page }) => {
  await openPairedPwa(page);
  await page.getByTestId('home-new-chat-fab').click();
  await expect(page.getByTestId('new-chat-submit-btn')).toBeEnabled();
  await page.goBack();
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(page).toHaveURL(`${baseUrl}/`);
});
