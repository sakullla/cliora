import { assertNoHorizontalOverflow, baseUrl, closeSheet, expect, installBridge, test } from './fixtures';

test('R3: terminal dual width mode, latched Ctrl+C, font size controls, and 2-step close', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(page.getByTestId('terminal-screen')).toBeVisible();

  // Default desktop width mode does not spam pty_resize on open
  const initialResizes = await page.evaluate(
    () => (window as any).__MOBILE_TEST__.getRpcLog().filter((c: any) => c.method === 'pty_resize').length,
  );
  expect(initialResizes).toBe(0);

  // Switch to mobile width mode -> triggers pty_set_width_mode(take_control: true)
  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-width-toggle').click();
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some((c: any) => c.method === 'pty_set_width_mode' && c.params.take_control === true),
      ),
    )
    .toBe(true);

  // Font size larger / smaller updates readout
  const fontReadout = page.getByTestId('terminal-font-size');
  const beforeFont = await fontReadout.textContent();
  await page.getByTestId('terminal-font-larger').click();
  await expect(fontReadout).not.toHaveText(beforeFont ?? '');
  await closeSheet(page, 'terminal-more-sheet');

  // Latched Ctrl + c sends \x03 immediately and auto-releases latch
  await page.getByTestId('terminal-key-ctrl').click();
  await expect(page.getByTestId('terminal-key-ctrl')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('terminal-input').fill('c');
  await expect(page.getByTestId('terminal-key-ctrl')).toHaveAttribute('aria-pressed', 'false');
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some((c: any) => c.method === 'pty_write_input' && c.params.data_base64 === btoa('\x03')),
      ),
    )
    .toBe(true);

  // 2-step terminal close confirmation -> calls pty_close and returns home
  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-close-btn').click();
  await expect(page.getByTestId('terminal-close-confirm-btn')).toBeVisible();
  await page.getByTestId('terminal-close-confirm-btn').click();
  await expect(page.getByTestId('home-screen')).toBeVisible();
  const closed = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().some((c: any) => c.method === 'pty_close'),
  );
  expect(closed).toBe(true);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
  test(`the terminal fills three quarters of a ${viewport.width}x${viewport.height} screen, with one line above it`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await installBridge(page, { pendingMode: 'none' });
    await page.goto(baseUrl);
    await page.getByTestId('terminal-row-pty-hidden').click();
    await expect(page.getByTestId('terminal-input')).toBeEnabled();
    const box = (await page.getByTestId('terminal-viewport').boundingBox())!;
    expect(box.y).toBeLessThanOrEqual(52);
    expect(box.height).toBeGreaterThanOrEqual(viewport.height * 0.75);
    await assertNoHorizontalOverflow(page, 'terminal');
  });
}

test('the hint about wide lines shows once, copying confirms itself, and reload asks for the screen again', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: (text: string) => { (window as any).copied = text; return Promise.resolve(); },
    } });
  });
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  const open = () => page.getByTestId('terminal-row-pty-hidden').click();
  const note = page.getByTestId('terminal-note');
  await open();
  await expect(note).toContainText('左右滑动');
  await page.getByTestId('terminal-back').click();
  await open();
  await expect(page.getByTestId('terminal-input')).toBeEnabled();
  await expect(note).toBeEmpty();

  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-copy-btn').click();
  await expect(note).toContainText('已复制');
  expect(await page.evaluate(() => (window as any).copied)).toContain('ready>');

  const replays = () => page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().filter((c: any) => c.method === 'pty_replay').length);
  const before = await replays();
  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-refresh-btn').click();
  await expect.poll(replays).toBe(before + 1);
});

test('a read-only terminal offers no input, no width change and no closing', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', permission: 'readonly' });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(page.getByTestId('terminal-blocked')).toContainText('只读');
  await expect(page.getByTestId('terminal-input')).toHaveCount(0);
  await expect(page.getByTestId('terminal-keybar')).toHaveCount(0);
  await page.getByTestId('terminal-more-btn').click();
  await expect(page.getByTestId('terminal-copy-btn')).toBeVisible();
  await expect(page.getByTestId('terminal-width-toggle')).toHaveCount(0);
  await expect(page.getByTestId('terminal-close-btn')).toHaveCount(0);
});

test('an open terminal follows a change of the system theme', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(page.getByTestId('terminal-input')).toBeEnabled();
  const colors = () => page.evaluate(() => {
    const viewport = document.querySelector('[data-testid="terminal-viewport"]')!;
    const drawn = viewport.querySelector('.xterm-scrollable-element')!;
    return [getComputedStyle(viewport.parentElement!).backgroundColor, getComputedStyle(drawn).backgroundColor];
  });
  const [light, drawnLight] = await colors();
  expect(drawnLight).toBe(light);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(async () => (await colors())[1]).not.toBe(light);
  const [dark, drawnDark] = await colors();
  expect(drawnDark).toBe(dark);
});

test('a line typed while the last one is being sent is kept', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.addInitScript(() => {
    const win = window as any;
    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd: string, args: any) => {
      if (args?.request?.method === 'pty_write_input') await new Promise<void>((resolve) => { win.finishSending = resolve; });
      return invoke(cmd, args);
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  const input = page.getByTestId('terminal-input');
  const send = page.getByTestId('terminal-send');
  const finish = async () => {
    await page.waitForFunction(() => (window as any).finishSending);
    await page.evaluate(() => { (window as any).finishSending(); (window as any).finishSending = null; });
  };
  await input.fill('ls');
  await send.click();
  await input.fill('pwd');
  await finish();
  await expect(send).toBeEnabled();
  await expect(input).toHaveValue('pwd');
  await send.click();
  await finish();
  await expect(input).toHaveValue('');
});
