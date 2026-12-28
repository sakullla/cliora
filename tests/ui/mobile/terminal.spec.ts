import { baseUrl, expect, installBridge, test } from './fixtures';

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
  await page.getByTestId('terminal-close-btn').click();
  await expect(page.getByTestId('terminal-close-confirm-btn')).toBeVisible();
  await page.getByTestId('terminal-close-confirm-btn').click();
  await expect(page.getByTestId('home-screen')).toBeVisible();
  const closed = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().some((c: any) => c.method === 'pty_close'),
  );
  expect(closed).toBe(true);
});
