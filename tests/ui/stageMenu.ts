import type { Page } from '@playwright/test';

/** Runs an entry of the session title bar's More menu, where the bar keeps what it has no room for. */
export async function stageMenuAction(page: Page, name: string | RegExp) {
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  await page.getByRole('menu', { name: '终端操作' }).getByRole('menuitem', { name }).click();
}

/** Shows or hides the quick input of a running terminal with its own button in the title bar. */
export async function toggleQuickInput(page: Page) {
  await page.getByRole('region', { name: '当前会话' }).locator('[data-stage-quick-input]').click();
}

/** Opens More and returns its pane layout entry, which carries the state of the split. */
export async function openStageMenuGridEntry(page: Page) {
  await page.locator('[data-tool="more"]').click();
  return page.locator('[data-workbench-menu="root"] [data-stage-menu-grid]');
}

/** Opens the pane layout panel, which lives behind the title bar's More menu. */
export async function openGridPicker(page: Page) {
  await (await openStageMenuGridEntry(page)).click();
  return page.locator('[data-grid-picker-popover]');
}

/** Applies one layout from the panel. */
export async function chooseGridLayout(page: Page, topology: '1' | '2h' | '2v' | '3c' | '3m' | '4g' | '4c') {
  await (await openGridPicker(page)).locator(`[data-grid-topology-option="${topology}"]`).click();
}
