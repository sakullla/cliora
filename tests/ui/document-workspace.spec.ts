import type { Page } from '@playwright/test';
import { mock } from '../../scripts/capture-ui-mock.mjs';
import { installToolsFixtures, toolsData } from '../../scripts/capture-tools-fixtures.mjs';
import { expect, test } from './sharedPage';

const shell = (page: Page) => page.locator('[data-document-shell]');
const pane = (page: Page) => shell(page).locator('[data-document-pane]');
const rows = (page: Page) => shell(page).locator('[data-resources] button:not([aria-expanded])');
const search = (page: Page) => shell(page).locator('[data-page-search]');

async function open(page: Page, tab: string, width = 1360, height = 840, language = 'zh') {
  await page.setViewportSize({ width, height });
  await page.addInitScript(mock as (theme: string) => Promise<void>, 'light');
  await page.addInitScript(installToolsFixtures, {
    data: toolsData(),
    storage: { 'cliora:language': language, 'cliora:interface-density': 'relaxed' },
  });
  await page.goto('/');
  await page.locator('.nav').getByRole('button', { name: language === 'en' ? 'Tools' : '工具', exact: true }).click();
  await page.getByRole('tab', { name: tab, exact: true }).click();
  await expect(rows(page).first()).toBeVisible();
}

test('a query can match both the name and the description, and keyboard preview returns to the current result', async ({ page }) => {
  await open(page, 'Agents');
  await search(page).fill('REVIEW 边界');
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first().locator('mark')).toHaveText(['review', '边界']);
  await search(page).press('ArrowDown');
  await expect(rows(page).first()).toBeFocused();
  await expect(pane(page)).toHaveCount(0);
  await page.keyboard.press('ArrowUp');
  await expect(search(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(pane(page).getByRole('heading', { name: 'reviewer', exact: true })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(pane(page).getByRole('heading', { name: 'plugin-reviewer', exact: true })).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(pane(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rows(page).last()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search(page)).toBeFocused();
  await expect(search(page)).toHaveValue('REVIEW 边界');
  await page.keyboard.press('Escape');
  await expect(rows(page)).toHaveCount(10);
});

test('narrow lists keep the selected result visible on return, even past the first screen', async ({ page }) => {
  await open(page, 'Skill', 840, 710);
  await search(page).fill('pdf 表单');
  // One PDF entry has no description and therefore cannot match both words.
  await expect(rows(page)).toHaveCount(14);
  await expect(rows(page).first().locator('mark')).toHaveText(['pdf', 'PDF', '表单']);
  await search(page).press('ArrowUp');
  const last = rows(page).last();
  await expect(last).toBeFocused();
  await expect(pane(page)).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(pane(page)).toBeFocused();
  await expect(search(page)).toBeHidden();
  await expect(pane(page)).toContainText('pdf-processing-14');
  await page.keyboard.press('Escape');
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: .99 });
  await expect(search(page)).toHaveValue('pdf 表单');
});

test('the divider preserves reading room and restores the chosen width after narrowing and focus mode', async ({ page }) => {
  await open(page, 'MCP', 1600);
  await rows(page).first().click();
  const separator = shell(page).getByRole('separator');
  await separator.press('End');
  await expect(separator).toHaveAttribute('aria-valuenow', '560');
  await separator.press('Shift+ArrowLeft');
  await expect(separator).toHaveAttribute('aria-valuenow', '512');
  await page.setViewportSize({ width: 1060, height: 720 });
  await expect(separator).toBeVisible();
  await expect.poll(() => pane(page).evaluate(element => element.clientWidth)).toBeGreaterThanOrEqual(420);
  await expect(separator).not.toHaveAttribute('aria-valuenow', '512');
  await page.setViewportSize({ width: 1600, height: 840 });
  await expect(separator).toHaveAttribute('aria-valuenow', '512');
  const toggle = pane(page).locator('[data-focus-toggle]');
  await toggle.click();
  await expect(search(page)).toBeHidden();
  await toggle.click();
  await expect(separator).toHaveAttribute('aria-valuenow', '512');
  await separator.dblclick();
  await expect(separator).toHaveAttribute('aria-valuenow', '320');
  await rows(page).first().focus();
  await page.setViewportSize({ width: 880, height: 710 });
  await expect(pane(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rows(page).first()).toBeFocused();
});

// Resize observers run once per frame, after layout. Two frames later every focus change they cause is done.
const settled = (page: Page) => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

test('narrowing hands the focus to the document when the browser dropped it, or when the divider had it', async ({ page }) => {
  await open(page, 'MCP', 1600);
  await rows(page).first().click();
  const separator = shell(page).getByRole('separator');
  await expect(separator).toBeVisible();
  // The browser can clear the focus of the hidden list before the observer runs. Clearing it here fixes the order.
  await rows(page).first().focus();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.setViewportSize({ width: 880, height: 710 });
  await expect(search(page)).toBeHidden();
  await expect(pane(page)).toBeFocused();
  await page.setViewportSize({ width: 1600, height: 840 });
  await expect(separator).toBeVisible();
  await separator.focus();
  await page.setViewportSize({ width: 880, height: 710 });
  await expect(pane(page)).toBeFocused();
  // A rapid wide–narrow transition can finish between two resize callbacks.
  // The resulting size is unchanged, so the browser need not notify again.
  await settled(page);
  const focusedDivider = await shell(page).evaluate(element => {
    const divider = element.querySelector<HTMLElement>('[role="separator"]')!;
    element.style.minWidth = '1040px';
    divider.focus();
    const focused = document.activeElement === divider;
    element.style.minWidth = '';
    return focused;
  });
  expect(focusedDivider).toBe(true);
  await expect(pane(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rows(page).first()).toBeFocused();
});

test('narrowing leaves the focus alone when it is outside the list, and so does showing a hidden page again', async ({ page }) => {
  await open(page, 'MCP', 1600);
  await rows(page).first().click();
  const separator = shell(page).getByRole('separator');
  const tab = page.getByRole('tab', { name: 'MCP', exact: true });
  await expect(separator).toBeVisible();
  await tab.focus();
  await page.setViewportSize({ width: 880, height: 710 });
  await expect(search(page)).toBeHidden();
  await settled(page);
  await expect(tab).toBeFocused();

  // The whole page hides, the window narrows meanwhile, and the page returns with the reader only.
  await page.setViewportSize({ width: 1600, height: 840 });
  await expect(separator).toBeVisible();
  await settled(page);
  await tab.blur();
  await shell(page).evaluate(element => { element.style.display = 'none'; });
  await settled(page);
  await page.setViewportSize({ width: 880, height: 710 });
  await settled(page);
  await shell(page).evaluate(element => { element.style.display = ''; });
  await expect(pane(page)).toBeVisible();
  await expect(search(page)).toBeHidden();
  await settled(page);
  await expect(page.locator('body')).toBeFocused();
});

test('a list without an open document keeps the focus on its row while the window narrows', async ({ page }) => {
  await open(page, 'MCP', 1600);
  await rows(page).nth(1).focus();
  await page.setViewportSize({ width: 880, height: 710 });
  await settled(page);
  await expect(rows(page).nth(1)).toBeFocused();
  await expect(pane(page)).toHaveCount(0);
});

test('a short window opens directly on usable rows and keeps the actions above the list footer', async ({ page }) => {
  await open(page, 'Plugins', 780, 480, 'en');
  await expect(rows(page).nth(1)).toBeInViewport({ ratio: .99 });
  const second = rows(page).nth(1);
  const box = (await second.boundingBox())!;
  // Click the existing coordinates so Playwright cannot auto-scroll the page for the test.
  await page.mouse.click(box.x + 32, box.y + box.height / 2);
  await expect(pane(page).getByRole('heading', { name: 'Release Kit', exact: true })).toBeVisible();
  await pane(page).getByRole('button', { name: 'Back to list' }).click();
  await expect(second).toBeFocused();
  await expect(second).toBeInViewport({ ratio: .99 });
  await page.getByRole('tab', { name: 'Configuration', exact: true }).click();
  await expect(page.locator('[data-tools-board]')).toBeVisible();
  await expect(page.locator('[data-tools-chrome-head]')).toBeInViewport();
});
