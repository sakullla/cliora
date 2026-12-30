import { assertNoHorizontalOverflow, baseUrl, expect, installBridge, test } from './fixtures';

test('R7: adaptive layout across 360/390/768/1024/1280 viewports with live resize draft preservation', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none', sessionState: 'ready' });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(baseUrl);
  await expect(page.getByTestId('app-shell')).toHaveAttribute('data-layout-mode', 'narrow');
  await expect(page.getByTestId('wide-left-rail')).toHaveCount(0);
  await assertNoHorizontalOverflow(page, 'home-360');

  // Open conversation on narrow screen and type draft
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('chat-composer-input').fill('Preserve across resize');
  await assertNoHorizontalOverflow(page, 'chat-360');

  // Resize to 768x1024 (portrait tablet, still <900 single-column)
  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(page.getByTestId('app-shell')).toHaveAttribute('data-layout-mode', 'narrow');
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Preserve across resize');
  await assertNoHorizontalOverflow(page, 'chat-768');

  // Resize to 1024x768 (>=900 wide rail + main canvas) -> chat & draft preserved without unmount
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.getByTestId('app-shell')).toHaveAttribute('data-layout-mode', 'wide');
  await expect(page.getByTestId('wide-left-rail')).toBeVisible();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Preserve across resize');
  await assertNoHorizontalOverflow(page, 'chat-1024');

  // Collapse & expand rail: collapsed strip must NEVER occlude chat-back-btn or chat-title
  await page.getByTestId('wide-rail-collapse-btn').click();
  await expect(page.getByTestId('wide-rail-collapsed-strip')).toBeVisible();
  await expect(page.getByTestId('wide-rail-expand-btn')).toBeVisible();
  await expect(page.getByTestId('wide-left-rail')).toBeHidden();

  const collapsed1024Hit = await page.evaluate(() => {
    const expand = document.querySelector('[data-testid="wide-rail-expand-btn"]')?.getBoundingClientRect();
    const back = document.querySelector('[data-testid="chat-back-btn"]')?.getBoundingClientRect();
    const title = document.querySelector('[data-testid="chat-title"]')?.getBoundingClientRect();
    if (!expand || !back || !title) return null;
    const hitEl = document.elementFromPoint(back.left + back.width / 2, back.top + back.height / 2);
    const backEl = document.querySelector('[data-testid="chat-back-btn"]');
    return {
      expandRight: expand.right,
      backLeft: back.left,
      titleLeft: title.left,
      hitsBackBtn: Boolean(backEl && hitEl && (hitEl === backEl || backEl.contains(hitEl))),
      hitsExpandBtn: Boolean(hitEl?.closest('[data-testid="wide-rail-expand-btn"]')),
    };
  });
  expect(collapsed1024Hit).not.toBeNull();
  expect(collapsed1024Hit!.expandRight).toBeLessThanOrEqual(collapsed1024Hit!.backLeft);
  expect(collapsed1024Hit!.expandRight).toBeLessThanOrEqual(collapsed1024Hit!.titleLeft);
  expect(collapsed1024Hit!.hitsBackBtn).toBe(true);
  expect(collapsed1024Hit!.hitsExpandBtn).toBe(false);

  // Resize to 1280x800 with rail still collapsed -> verify zero header occlusion AND comfortable reading width
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId('app-shell')).toHaveAttribute('data-layout-mode', 'wide-split');

  const wide1280Metrics = await page.evaluate(() => {
    const expand = document.querySelector('[data-testid="wide-rail-expand-btn"]')?.getBoundingClientRect();
    const back = document.querySelector('[data-testid="chat-back-btn"]')?.getBoundingClientRect();
    const title = document.querySelector('[data-testid="chat-title"]')?.getBoundingClientRect();
    const canvas = document.querySelector('[data-testid="main-canvas"]')?.getBoundingClientRect();
    const timeline = document.querySelector('[data-testid="chat-timeline"]')?.getBoundingClientRect();
    const composer = document.querySelector('[data-testid="chat-composer"]')?.getBoundingClientRect();
    if (!expand || !back || !title || !canvas || !timeline || !composer) return null;
    const hitEl = document.elementFromPoint(back.left + back.width / 2, back.top + back.height / 2);
    const backEl = document.querySelector('[data-testid="chat-back-btn"]');
    return {
      expandRight: expand.right,
      backLeft: back.left,
      titleLeft: title.left,
      hitsBackBtn: Boolean(backEl && hitEl && (hitEl === backEl || backEl.contains(hitEl))),
      canvasWidth: canvas.width,
      timelineWidth: timeline.width,
      composerWidth: composer.width,
    };
  });
  expect(wide1280Metrics).not.toBeNull();
  expect(wide1280Metrics!.expandRight).toBeLessThanOrEqual(wide1280Metrics!.backLeft);
  expect(wide1280Metrics!.expandRight).toBeLessThanOrEqual(wide1280Metrics!.titleLeft);
  expect(wide1280Metrics!.hitsBackBtn).toBe(true);
  expect(wide1280Metrics!.canvasWidth).toBeGreaterThan(1000);
  expect(wide1280Metrics!.timelineWidth).toBeLessThanOrEqual(820.5);
  expect(wide1280Metrics!.composerWidth).toBeLessThanOrEqual(820.5);

  // Expand rail back and open Changes side-by-side with Chat
  await page.getByTestId('wide-rail-expand-btn').click();
  await expect(page.getByTestId('wide-left-rail')).toBeVisible();
  await page.getByTestId('chat-changes-btn').click();
  await expect(page.getByTestId('chat-split-shell')).toBeVisible();
  await expect(page.getByTestId('chat-changes-pane')).toBeVisible();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Preserve across resize');
  await assertNoHorizontalOverflow(page, 'chat-split-1280');

  // Escape with a modal sheet open closes ONLY the sheet, keeping chat-changes-pane open
  await page.getByTestId('chat-menu-btn').click();
  await expect(page.getByTestId('session-menu-sheet')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('session-menu-sheet')).toHaveCount(0);
  await expect(page.getByTestId('chat-changes-pane')).toBeVisible();

  // Expand diff full-width -> first Escape collapses expanded diff, second Escape closes split pane & restores focus to chat-changes-btn
  await page.getByTestId('changes-expand-wide-btn').click();
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('aria-hidden', 'true');
  const expandedPaneWidth = await page.getByTestId('chat-changes-pane').evaluate((el) => el.getBoundingClientRect().width);
  expect(expandedPaneWidth).toBeGreaterThan(900);

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chat-changes-pane')).toBeVisible();
  await expect(page.getByTestId('chat-screen')).not.toHaveAttribute('aria-hidden', 'true');

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chat-changes-pane')).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid')))
    .toBe('chat-changes-btn');

  // Resize back to 390x844 -> draft still preserved, zero overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('app-shell')).toHaveAttribute('data-layout-mode', 'narrow');
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Preserve across resize');
  await assertNoHorizontalOverflow(page, 'chat-390-after-resize');
});

test('the wide home names the computer and slash opens search only outside sheets', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await expect(page.getByTestId('wide-empty-canvas')).toContainText('Studio-Linux');
  await page.getByTestId('home-more-btn').click();
  await page.keyboard.press('/');
  await expect(page.getByTestId('search-input')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.keyboard.press('/');
  await expect(page.getByTestId('search-input')).toBeFocused();
  await expect(page.getByTestId('search-input')).toHaveValue('');
});

test('the wide list is the same list, marks the open session and leaves one primary button', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await installBridge(page, { extraSessions: 6, extraWaiting: 1 });
  await page.goto(baseUrl);
  const rail = page.getByTestId('wide-left-rail');
  await expect(rail.getByTestId('conversation-row-acp-extra-1')).toContainText('npm run build');
  await expect(page.getByTestId('wide-empty-canvas').locator('button')).toHaveCount(0);
  await expect(page.getByTestId('home-new-chat-fab')).toHaveCount(1);
  await page.getByTestId('home-more-btn').click();
  await page.getByTestId('home-more-btn-search').click();
  await expect(page.getByTestId('main-canvas').getByTestId('search-screen')).toBeVisible();
  await expect(rail).toBeVisible();
  await rail.getByTestId('conversation-row-acp-extra-2').click();
  await expect(rail.getByTestId('conversation-row-acp-extra-2')).toHaveAttribute('aria-current', 'page');
  await assertNoHorizontalOverflow(page, 'home-1024');
});

for (const width of [900, 1200]) {
  test(`at ${width}px a request beside the list is the only primary button`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await installBridge(page);
    await page.goto(baseUrl);
    const filled = () => page.locator('button:visible').evaluateAll((buttons) => {
      const probe = document.createElement('i');
      probe.style.background = 'var(--accent)';
      document.body.append(probe);
      const accent = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return buttons.filter((button) => getComputedStyle(button).backgroundColor === accent
        && button.getBoundingClientRect().width > 60).map((button) => (button as HTMLElement).dataset.testid);
    });
    await expect(page.getByTestId('home-new-chat-fab')).toBeEnabled();
    expect(await filled()).toEqual(['home-new-chat-fab']);
    await page.getByTestId('pending-item-attn-1').click();
    await expect(page.getByTestId('approval-dock-card')).toBeVisible();
    await expect.poll(filled).toHaveLength(1);
    expect((await filled())[0]).toContain('approve-once');
  });
}

test('beside the list, what arrives in the open conversation is read and the rest is not', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await installBridge(page, { pendingMode: 'none', extraSessions: 3 });
  await page.goto(baseUrl);
  const main = page.getByTestId('conversation-row-acp-main');
  await main.click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  const finish = (id: string, text: string) => page.evaluate(([session, reply]) =>
    (window as any).__MOBILE_TEST__.finishReply(session, { text: reply }), [id, text]);
  await finish('acp-main', 'Read as it comes.');
  await finish('acp-extra-1', 'Nobody looks.');
  await expect(page.getByTestId('chat-screen')).toContainText('Read as it comes.');
  await expect(page.getByTestId('conversation-row-acp-extra-1').getByTestId('unread-dot')).toBeVisible();
  await expect(main.getByTestId('unread-dot')).toHaveCount(0);
  await page.getByTestId('conversation-row-acp-extra-2').click();
  await expect(main.getByTestId('unread-dot')).toHaveCount(0);
});
