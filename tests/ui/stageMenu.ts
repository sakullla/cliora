import type { Page } from '@playwright/test';

/** Runs an entry of the session title bar's More menu, where the bar keeps what it has no room for. */
export async function stageMenuAction(page: Page, name: string | RegExp) {
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  await page.getByRole('menu', { name: '终端操作' }).getByRole('menuitem', { name }).click();
}
