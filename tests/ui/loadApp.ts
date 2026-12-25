import type { Locator, Page } from '@playwright/test';

/** Retry only the documented network failure; a missing app shell is a test failure. */
export async function loadApp(page: Page) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await page.goto('/');
    } catch (error) {
      if (!/net::ERR_NO_BUFFER_SPACE/.test(String(error)) || attempt >= 3) throw error;
      process.stdout.write(`\n[env-retry] page.goto net::ERR_NO_BUFFER_SPACE, load attempt ${attempt + 1}/3\n`);
      continue;
    }
    await page.getByRole('navigation', { name: '页面' }).waitFor({ state: 'attached', timeout: 8000 });
    return;
  }
}

/**
 * Waits until the caret frame of a draft the app just wrote has run. Picking a menu item,
 * inserting a prompt or a quote, recalling history and restoring a draft all set the text at
 * once and place focus and caret in a later animation frame. `fill` selects everything and
 * inserts in two steps; when that frame lands between them, the new text is appended to the
 * old draft, or goes to the wrong field. Neither the value nor the caret position shows
 * whether the frame has run. Callbacks run in request order, so a frame requested here,
 * after the text is visible, resolves behind it.
 */
export async function draftCaretSettled(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

/** Navigate from the default Workbench landing page to Home (works in zh and en). */
export async function openHome(page: Page) {
  await page.locator('.nav button[aria-label="首页"], .nav button[aria-label="Home"]').click();
}

/** Switches the configuration of a CLI on the home page: its menu, then the name. */
export async function chooseProfile(tools: Locator, trigger: string | RegExp, name: string) {
  await tools.getByRole('button', { name: trigger }).click();
  await tools.page().getByRole('listbox', { name: trigger }).getByRole('option', { name }).click();
}
