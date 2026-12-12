import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installPlatformFixture, openWorkbench } from './workbenchMock';

test.beforeEach(async ({ page }) => {
  await installPlatformFixture(page);
});

const SHOP = { id: 'p1', name: 'Shop', path: 'C:/repos/shop', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} };
const BASE = { kind: 'default', reference: 'origin/develop', commit: 'c0ffee1c0ffee1c0ffee1c0ffee1c0ffee1c0ff', shortCommit: 'c0ffee1', available: true };

async function openWorktreeAdvanced(page: Page, options: { resume?: boolean } = {}) {
  await page.addInitScript(({ shop, base, resume }) => {
    Object.assign(window, { __projects: [shop], __basePreview: base, __resumeLatestAvailable: resume });
  }, { shop: SHOP, base: BASE, resume: !!options.resume });
  await openWorkbench(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await launcher.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /Shop/ }).click();
  await launcher.getByRole('radiogroup', { name: '启动位置', exact: true }).getByRole('radio', { name: /Worktree/ }).click();
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = page.locator('[data-launcher-advanced-drawer]');
  await expect(drawer).toBeVisible();
  return { launcher, drawer };
}

/** Vertical gap in px between the bottom of `upper` and the top of `lower`. */
async function gapBetween(page: Page, upper: string, lower: string) {
  return page.evaluate(([a, b]) => {
    const top = document.querySelector(a)!.getBoundingClientRect();
    const bottom = document.querySelector(b)!.getBoundingClientRect();
    return Math.round(bottom.top - top.bottom);
  }, [upper, lower]);
}

test('a worktree-only advanced dialog is named for worktrees, dismisses with a secondary Done, and labels its refresh button', async ({ page }) => {
  const { drawer } = await openWorktreeAdvanced(page);
  const dialog = page.getByRole('dialog', { name: '工作树设置' });
  await expect(dialog).toBeVisible();
  await expect(page.getByRole('dialog', { name: '高级设置' })).toHaveCount(0);

  // The settings apply as they change: one secondary Done, no primary confirm.
  const done = drawer.locator('[data-launcher-advanced-done]');
  await expect(done).toHaveText('完成');
  await expect(done).toHaveAttribute('data-variant', 'secondary');
  await expect(drawer.locator('[data-variant="primary"]')).toHaveCount(0);

  // The base refresh names itself and lines up with its input.
  const refresh = drawer.locator('[data-launcher-base-refresh]');
  await expect(refresh).toHaveAttribute('aria-label', '刷新远端分支');
  await expect(refresh).toHaveAttribute('title', '刷新远端分支');
  const baseInput = drawer.getByRole('textbox', { name: /基于/ });
  const [inputBox, refreshBox] = await Promise.all([baseInput.boundingBox(), refresh.boundingBox()]);
  expect(Math.abs(inputBox!.height - refreshBox!.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(inputBox!.y - refreshBox!.y)).toBeLessThanOrEqual(1);

  // Hierarchy: group title -> first field is tighter than field row -> field row.
  const section = '[data-launcher-advanced-drawer] section';
  const titleGap = await gapBetween(page, `${section} > span`, `${section} > div`);
  const rowGap = await gapBetween(page, `${section} > div`, `${section} > label`);
  expect(titleGap).toBe(4);
  expect(rowGap).toBe(12);

  await done.click();
  await expect(drawer).toHaveCount(0);
});

test('with more than worktree fields the dialog keeps its general title and separates groups wider than title-to-field', async ({ page }) => {
  const { drawer } = await openWorktreeAdvanced(page, { resume: true });
  await expect(page.getByRole('dialog', { name: '高级设置' })).toBeVisible();
  const sections = drawer.locator('section');
  await expect(sections).toHaveCount(2);
  const measures = await drawer.evaluate((root) => {
    const [first, second] = [...root.querySelectorAll('section')];
    const title = first.querySelector(':scope > span')!.getBoundingClientRect();
    const field = first.querySelector(':scope > div')!.getBoundingClientRect();
    const lastField = first.lastElementChild!.getBoundingClientRect();
    const next = second.firstElementChild!.getBoundingClientRect();
    return {
      titleToField: Math.round(field.top - title.bottom),
      betweenGroups: Math.round(next.top - lastField.bottom),
      hairline: getComputedStyle(second).borderTopWidth,
    };
  });
  expect(measures.titleToField).toBeLessThan(measures.betweenGroups);
  expect(measures.betweenGroups).toBeGreaterThanOrEqual(20);
  expect(measures.hairline).toBe('1px');
});

test('the launcher prompt row uses one control size and one text size', async ({ page }) => {
  await openWorkbench(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const foot = page.locator('[data-workbench-launcher] [data-task-field] > div').last();
  await expect(foot.locator('[data-launcher-submit]')).toBeVisible();
  await expect.poll(() => foot.locator('button').count()).toBeGreaterThan(1);
  const sizes = await foot.evaluate((row) => [...row.querySelectorAll('button')]
    .filter((button) => button.getBoundingClientRect().width > 0)
    .map((button) => ({ height: Math.round(button.getBoundingClientRect().height), font: getComputedStyle(button).fontSize })));
  expect(new Set(sizes.map((size) => size.height)).size).toBe(1);
  expect(new Set(sizes.map((size) => size.font)).size).toBe(1);
});
