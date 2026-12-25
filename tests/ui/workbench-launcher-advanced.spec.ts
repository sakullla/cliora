import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installPlatformFixture, openWorkbench } from './workbenchMock';

test.beforeEach(async ({ page }) => {
  await installPlatformFixture(page);
});

const SHOP = { id: 'p1', name: 'Shop', path: 'C:/repos/shop', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} };
const BASE = {
  kind: 'default',
  reference: 'origin/develop',
  commit: 'c0ffee1c0ffee1c0ffee1c0ffee1c0ffee1c0ff',
  shortCommit: 'c0ffee1',
  candidates: ['origin/develop', 'origin/main', 'main'],
  branches: ['main', 'release'],
  available: true,
};

async function openWorktreeAdvanced(page: Page, options: { resume?: boolean; base?: Record<string, unknown>; baseUpdateFails?: boolean; prompt?: string } = {}) {
  await page.addInitScript(({ shop, base, resume, baseUpdateFails }) => {
    Object.assign(window, {
      __projects: [shop],
      __basePreview: base,
      __resumeLatestAvailable: resume,
      __baseUpdateFails: baseUpdateFails,
    });
  }, { shop: SHOP, base: options.base ?? BASE, resume: !!options.resume, baseUpdateFails: !!options.baseUpdateFails });
  await openWorkbench(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await launcher.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /Shop/ }).click();
  if (options.prompt) {
    await launcher.locator('[data-launcher-input]').fill(options.prompt);
  }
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

test('a worktree-only advanced dialog is named for worktrees, dismisses with a secondary Done, labels its refresh button, and leaves a prompt row of one control size', async ({ page }) => {
  const { launcher, drawer } = await openWorktreeAdvanced(page);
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
  const baseControl = drawer.locator('[data-launcher-base]');
  const [inputBox, refreshBox] = await Promise.all([baseControl.boundingBox(), refresh.boundingBox()]);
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

  // The prompt row uses one control size and one text size.
  const foot = launcher.locator('[data-task-field] > div').last();
  await expect(foot.locator('[data-launcher-submit]')).toBeVisible();
  await expect.poll(() => foot.locator('button').count()).toBeGreaterThan(1);
  const sizes = await foot.evaluate((row) => [...row.querySelectorAll('button')]
    .filter((button) => button.getBoundingClientRect().width > 0)
    .map((button) => ({ height: Math.round(button.getBoundingClientRect().height), font: getComputedStyle(button).fontSize })));
  expect(new Set(sizes.map((size) => size.height)).size).toBe(1);
  expect(new Set(sizes.map((size) => size.font)).size).toBe(1);
});

test('with more than worktree fields the dialog keeps its general title and separates groups wider than title-to-field', async ({ page }) => {
  const { drawer } = await openWorktreeAdvanced(page, { resume: true });
  await expect(page.getByRole('dialog', { name: '高级设置' })).toBeVisible();
  const sections = drawer.locator('section');
  await expect(sections).toHaveCount(2);
  // The dialog opens with a scale; distances count once it has ended.
  await page.evaluate(() => Promise.all(document.getAnimations().filter((item) => item.effect?.getComputedTiming().iterations !== Infinity).map((item) => item.finished.catch(() => null))));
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
  // Space alone separates the groups.
  expect(measures.hairline).toBe('0px');
});

test('worktree settings populate default base and auto-generated branch, offer one searchable base dropdown, and surface refresh errors inline', async ({ page }) => {
  const { launcher, drawer } = await openWorktreeAdvanced(page, {
    prompt: 'Fix worktree dropdown',
    baseUpdateFails: true,
  });

  const baseTrigger = drawer.locator('[data-launcher-base]');
  const branchTrigger = drawer.locator('[data-launcher-branch]');
  const panel = page.locator('[data-select-panel]');

  // Both default base ref and auto-generated branch name are shown as real values.
  await expect(baseTrigger).toHaveAttribute('data-value', 'origin/develop');
  await expect(branchTrigger).toContainText('fix-worktree-dropdown');
  await expect(drawer.locator('[data-launcher-base-meta]')).toContainText('c0ffee1');
  await expect(drawer.locator('[data-launcher-branch-meta]')).toContainText('取自任务首行');

  // Opening the base dropdown lists all candidates even when the default ref is populated.
  await baseTrigger.click();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('option')).toHaveCount(3);
  await expect(panel.getByRole('option', { name: /origin\/develop/ })).toContainText('默认');

  // Escape closes only the dropdown, keeping the modal open.
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(drawer).toBeVisible();

  // Picking another branch updates the value and marks worktree settings customized.
  await baseTrigger.click();
  await panel.getByRole('option', { name: 'origin/main', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(baseTrigger).toHaveAttribute('data-value', 'origin/main');

  // A ref no option lists can be typed: it leads the list and Enter keeps what was typed.
  await baseTrigger.click();
  await panel.locator('input').fill('origin/release');
  await expect(panel.getByRole('option').first()).toContainText('使用 “origin/release”');
  await panel.locator('input').press('Enter');
  await expect(panel).toHaveCount(0);
  await expect(baseTrigger).toHaveAttribute('data-value', 'origin/release');

  // Refreshing the selected base surfaces the backend error inside the modal.
  const refresh = drawer.locator('[data-launcher-base-refresh]');
  await expect(refresh).toBeEnabled();
  await refresh.click();
  const errorBox = drawer.locator('[data-launcher-base-error]');
  await expect(errorBox).toBeVisible();
  await expect(errorBox).toContainText('更新远程基点失败：网络不可用');
  await expect.poll(() => page.evaluate(() => ((window as unknown as { __baseUpdates?: Array<{ base?: { reference?: string } }> }).__baseUpdates ?? []).at(-1)?.base?.reference)).toBe('origin/release');

  // Using cached base clears the error and marks stale cache status.
  await errorBox.getByRole('button', { name: '使用缓存（可能过期）' }).click();
  await expect(errorBox).toHaveCount(0);
  await expect(drawer.locator('[data-launcher-base-meta]')).toContainText('正在使用缓存基点');

  // The branch dropdown offers the auto name, shows taken branches, and accepts a new name.
  await branchTrigger.click();
  await expect(panel.getByRole('option', { name: /fix-worktree-dropdown/ })).toContainText('自动');
  const taken = panel.getByRole('option', { name: /main/ });
  await expect(taken).toContainText('已存在');
  await expect(taken).toHaveAttribute('aria-disabled', 'true');
  await panel.locator('input').fill('custom-branch');
  await panel.locator('input').press('Enter');
  await expect(panel).toHaveCount(0);
  await expect(drawer.locator('[data-launcher-branch-meta]')).toContainText('自定义');
  await drawer.locator('[data-launcher-branch-reset]').click();
  await expect(branchTrigger).toContainText('fix-worktree-dropdown');
  await expect(drawer.locator('[data-launcher-branch-meta]')).toContainText('取自任务首行');

  // Selecting the repository default ref back returns to tracking the default base (base: null).
  await baseTrigger.click();
  await panel.getByRole('option', { name: /origin\/develop/ }).click();
  await expect(baseTrigger).toHaveAttribute('data-value', 'origin/develop');
  await expect.poll(() => page.evaluate(() => ((window as unknown as { __baseReads?: Array<{ base?: unknown }> }).__baseReads ?? []).at(-1)?.base ?? null)).toBeNull();
  await drawer.locator('[data-launcher-advanced-done]').click();
  await launcher.locator('[data-launcher-submit]').click();
  await expect.poll(() => page.evaluate(() => {
    const launches = (window as unknown as { __launches?: Array<{ worktree?: { base?: { kind?: string }; branch?: string } }> }).__launches ?? [];
    const wt = launches.at(-1)?.worktree;
    return wt ? { base: wt.base, branch: wt.branch ?? null } : null;
  })).toEqual({ base: { kind: 'default' }, branch: null });
});

test('worktree settings display unavailable base reason inline inside the modal', async ({ page }) => {
  const { drawer } = await openWorktreeAdvanced(page, {
    base: {
      kind: 'default',
      reference: null,
      commit: null,
      shortCommit: null,
      candidates: ['main', 'release'],
      available: false,
      reason: '无法确定仓库默认分支，请选择基点。',
      proposedBranch: 'shop',
    },
  });

  const errorBox = drawer.locator('[data-launcher-base-error]');
  await expect(errorBox).toBeVisible();
  await expect(errorBox).toContainText('无法确定仓库默认分支，请选择基点。');

  // Candidate dropdown is still usable to recover from an unavailable default.
  const baseTrigger = drawer.locator('[data-launcher-base]');
  await baseTrigger.click();
  const panel = page.locator('[data-select-panel]');
  await expect(panel.getByRole('option')).toHaveCount(2);
  await panel.getByRole('option', { name: 'release', exact: true }).click();
  await expect(baseTrigger).toHaveAttribute('data-value', 'release');
  await expect(errorBox).toHaveCount(0);
});
