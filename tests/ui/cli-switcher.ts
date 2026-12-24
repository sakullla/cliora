import { expect, type Page } from '@playwright/test';

/** The dropdown in the 工具 header; its accessible name starts with the current CLI. It exists only while the page is too narrow for the list. */
export const cliSwitcher = (page: Page) => page.getByRole('button', { name: /，切换 CLI$/ });

/** The managed CLIs standing beside the open one on a wide page (absent with a single CLI). */
export const cliList = (page: Page) => page.getByRole('navigation', { name: '工具列表' });

/** One CLI of that list, by its full name. */
export const cliItem = (page: Page, name: string) => cliList(page).getByRole('button').filter({ has: page.getByText(name, { exact: true }) });

/** The heading that names the open CLI, in every layout. */
export const cliHeading = (page: Page, name: string) => page.locator('[data-workspace-chrome]').getByRole('heading', { level: 2, name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:，切换 CLI)?$`) });

/** Opens 工具 and picks a CLI: from the list, from the narrow header dropdown, or it already is the only one. */
export async function openCli(page: Page, name: string) {
  const nav = page.getByRole('navigation', { name: '页面' });
  if (!await page.getByRole('heading', { name: '工具', level: 1 }).isVisible()) await nav.getByRole('button', { name: '工具', exact: true }).click();
  await expect(page.locator('[data-workspace-chrome] h2')).toBeVisible();
  if (await cliHeading(page, name).count()) return;
  if (await cliList(page).count()) await cliItem(page, name).click();
  else {
    await cliSwitcher(page).click();
    await page.getByRole('listbox', { name: /，切换 CLI$/ }).getByRole('option').filter({ has: page.getByText(name, { exact: true }) }).click();
  }
  // An unsaved draft asks first; the caller answers, and the CLI changes only after that.
  await expect(cliHeading(page, name).or(page.locator('dialog[open]')).first()).toBeVisible();
}
