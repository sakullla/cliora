import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';

/**
 * ADR-8 (R11): a worktree file the host cannot read shows one error card with the
 * host's own reason, the path and the follow-up actions; retry asks the host again.
 */

const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const HOST_REASON = '目标文件不存在于 HEAD 或工作区';

async function installMissingFile(page: Page) {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      directory: 'C:/work/app',
      timeline: [agentMessage('m1', '已整理改动。')] as never,
    })],
    worktreeChanges: {
      a1: {
        available: true,
        reason: null,
        branch: 'main',
        truncated: false,
        files: [
          { path: 'docs/计划 (草稿)/missing.md', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 0 },
          { path: 'src/fresh.ts', oldPath: null, status: 'untracked', staged: false, unstaged: true, additions: 1, deletions: 0 },
        ],
      },
    },
    // Only src/fresh.ts answers; the other path makes acp_worktree_file_diff reject with HOST_REASON.
    worktreeDiffs: {
      'src/fresh.ts': {
        path: 'src/fresh.ts',
        oldPath: null,
        change: 'add',
        oldText: null,
        newText: 'export const fresh = true;\n',
        isBinary: false,
        truncated: false,
      },
    },
  });
  await openWorkbench(page);
  await expect(panelOf(page)).toBeVisible();
}

async function openMissingFile(page: Page) {
  await page.locator('[data-tool="inspector"]').click();
  const inspector = panelOf(page).locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await inspector.locator('[data-acp-inspector-tab="changes"]').click();
  await inspector.locator('[data-acp-inspector-file="docs/计划 (草稿)/missing.md"]').click();
  const drawer = inspector.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  return drawer;
}

for (const width of [1360, 720] as const) {
  test(`a worktree read failure shows an error card whose retry, copy and open actions work at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    const pageErrors: string[] = [];
    const onError = (error: Error) => pageErrors.push(error.message);
    // The shared page outlives this test, so the listener is removed in finally.
    page.on('pageerror', onError);
    try {
      await installMissingFile(page);
      const drawer = await openMissingFile(page);

      const card = drawer.locator('[data-acp-diff-error-card]');
      await expect(card).toBeVisible();
      await expect(card).toHaveAttribute('role', 'alert');
      await expect(card).toContainText('无法读取这个文件');
      // The host's message is shown verbatim, not rewritten.
      await expect(card.locator('[data-acp-diff-error-reason]')).toHaveText(HOST_REASON);
      await expect(card.locator('[data-acp-diff-error-path]')).toHaveText('docs/计划 (草稿)/missing.md');
      // The plain paragraph error is gone; one card carries the failure.
      await expect(drawer.locator('[data-acp-diff-drawer-fallback]')).toHaveCount(0);

      const retry = card.locator('[data-acp-diff-error-retry]');
      const copy = card.locator('[data-acp-diff-error-copy]');
      await expect(retry).toBeEnabled();
      await expect(copy).toBeEnabled();
      await expect(retry).toHaveText('重试');
      await expect(copy).toHaveText('复制路径');

      // Retry clears the auto-load key, so the same file is requested again and fails the same way.
      const queriesBefore = (await testState(page)).worktreeDiffQueries
        .filter(([, path]: [string, string]) => path === 'docs/计划 (草稿)/missing.md').length;
      expect(queriesBefore).toBe(1);
      await retry.click();
      await expect.poll(async () => (await testState(page)).worktreeDiffQueries
        .filter(([, path]: [string, string]) => path === 'docs/计划 (草稿)/missing.md').length).toBe(2);
      await expect(card.locator('[data-acp-diff-error-reason]')).toHaveText(HOST_REASON);
      // A failed retry does not start an automatic retry loop.
      await page.waitForTimeout(300); // deliberate: nothing else is requested within this window
      expect((await testState(page)).worktreeDiffQueries
        .filter(([, path]: [string, string]) => path === 'docs/计划 (草稿)/missing.md').length).toBe(2);

      // Copy path writes exactly the shown path.
      await page.evaluate(() => {
        (window as any).__copied = [];
        const original = navigator.clipboard?.writeText?.bind(navigator.clipboard);
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text: string) => { (window as any).__copied.push(text); if (original) { try { await original(text); } catch { /* ignored */ } } } },
        });
      });
      await copy.click();
      await expect(copy).toHaveAttribute('data-copy-result', 'copied');
      await expect.poll(() => page.evaluate(() => (window as any).__copied)).toEqual(['docs/计划 (草稿)/missing.md']);

      // Open externally hands the same path to the host.
      const open = card.locator('[data-acp-diff-error-open]');
      await expect(open).toHaveText('在外部打开');
      await open.click();
      await expect.poll(async () => (await testState(page)).opens).toEqual([['a1', 'docs/计划 (草稿)/missing.md']]);

      // The card stays inside the drawer without horizontal overflow.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      const cardBox = (await card.boundingBox())!;
      const drawerBox = (await drawer.boundingBox())!;
      expect(cardBox.x).toBeGreaterThanOrEqual(drawerBox.x - 1);
      expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(drawerBox.x + drawerBox.width + 1);
      expect(pageErrors).toEqual([]);
    } finally {
      page.off('pageerror', onError);
    }
  });
}

test('stepping from a failed file to a readable one and back asks the host again', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installMissingFile(page);
  const drawer = await openMissingFile(page);
  await expect(drawer.locator('[data-acp-diff-error-card]')).toBeVisible();

  // The untracked file reads `?` in the file list; the failed modified one reads `M`.
  await expect(drawer.locator('[data-acp-diff-drawer-file="src/fresh.ts"] [data-acp-diff-file-status]')).toHaveText('?');
  await expect(drawer.locator('[data-acp-diff-drawer-file="docs/计划 (草稿)/missing.md"] [data-acp-diff-file-status]')).toHaveText('M');

  await drawer.locator('[data-acp-diff-drawer-file="src/fresh.ts"]').click();
  await expect(drawer.locator('[data-acp-diff-error-card]')).toHaveCount(0);
  await expect(drawer).toContainText('export const fresh = true;');
  await drawer.locator('[data-acp-diff-drawer-file="docs/计划 (草稿)/missing.md"]').click();
  await expect(drawer.locator('[data-acp-diff-error-card]')).toBeVisible();
  await expect.poll(async () => (await testState(page)).worktreeDiffQueries
    .filter(([, path]: [string, string]) => path === 'docs/计划 (草稿)/missing.md').length).toBe(2);
});
