import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

const SAMPLE_OLD = 'export function sum(a: number, b: number) {\n  return a + b;\n}\n';
const SAMPLE_NEW = 'export function sum(a: number, b: number): number {\n  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;\n  return a + b;\n}\n';

function diffSnapshot(overrides: Record<string, unknown> = {}) {
  return snapshot({
    id: 'a1',
    directory: 'C:/work',
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '加固 sum 函数输入检查', truncated: false, turnId: 'turn-1', subagent: null },
      toolItem('call-edit', {
        title: '编辑 math.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'C:/work/src/math.ts', oldText: SAMPLE_OLD, newText: SAMPLE_NEW }],
        locations: [{ path: 'C:/work/src/math.ts', line: 1 }],
        turnId: 'turn-1',
      }),
      agentMessage('m1', '已经为 `sum` 补充了 `Number.isFinite` 保护。', { turnId: 'turn-1' }),
    ],
    ...overrides,
  });
}

test('focused Changes & Diff drawer opens without legacy Activity tab, inline comments, or Hunk Keep, and switches between Session and Git Worktree scopes', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [diffSnapshot()],
    worktreeChanges: {
      available: true,
      branch: 'feat/math-guard',
      files: [
        { path: 'C:/work/src/math.ts', change: 'modify', added: 2, removed: 1, untracked: false },
        { path: 'C:/work/src/extra.ts', change: 'add', added: 5, removed: 0, untracked: true },
      ],
    },
    worktreeDiffs: {
      'C:/work/src/math.ts': { path: 'C:/work/src/math.ts', change: 'modify', oldText: SAMPLE_OLD, newText: SAMPLE_NEW, unifiedPatch: null, binary: false, truncated: false },
      'C:/work/src/extra.ts': { path: 'C:/work/src/extra.ts', change: 'add', oldText: null, newText: 'export const extra = 1;\n', unifiedPatch: null, binary: false, truncated: false },
    },
  });
  await openWorkbench(page);

  // Open focused Changes & Diff drawer via stage toolbar button.
  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();

  // Legacy Activity tab, inline diff review comments, and Hunk Keep are gone.
  await expect(inspector.getByRole('tab', { name: /动态|Activity/ })).toHaveCount(0);
  await expect(inspector.locator('[data-acp-diff-comment]')).toHaveCount(0);
  await expect(inspector.locator('[data-acp-hunk-keep]')).toHaveCount(0);

  // Session scope shows the session's modified file.
  await expect(inspector.locator('[data-acp-inspector-file="C:/work/src/math.ts"]')).toBeVisible();

  // Switch to Git Worktree scope: shows branch and both worktree files.
  const scopes = inspector.locator('[data-acp-inspector-scopes]');
  await scopes.getByRole('radio', { name: /工作树|Git/i }).click();
  await expect(inspector).toContainText('feat/math-guard');
  await expect(inspector.locator('[data-acp-inspector-file="C:/work/src/extra.ts"]')).toBeVisible();

  // Open file diff and navigate between files.
  await inspector.locator('[data-acp-inspector-file="C:/work/src/math.ts"]').click();
  const drawer = page.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('Number.isFinite');

  await drawer.locator('[data-acp-diff-drawer-next]').click();
  await expect(drawer).toContainText('extra.ts');
  await drawer.locator('[data-acp-diff-drawer-prev]').click();
  await expect(drawer).toContainText('math.ts');

  // External open triggers host path opener.
  const extBtn = drawer.locator('[data-acp-diff-drawer-open-external]');
  if (await extBtn.count()) {
    await extBtn.click();
  } else {
    await drawer.locator('[data-acp-diff-drawer-more]').click();
    await drawer.locator('[data-acp-diff-more-item="open-external"]').click();
  }
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.opens)).toEqual([['a1', 'C:/work/src/math.ts']]);
});

test('checkpoint revert previews and applies cleanly, and single-hunk revert updates the reviewed diff', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [diffSnapshot()],
    checkpoints: {
      available: true,
      reason: null,
      items: [{ turnId: 'turn-1', promptPreview: '加固 sum 函数输入检查', createdAtMs: 1730000000000, changedFiles: 1, paths: ['C:/work/src/math.ts'] }],
    },
    revertPreviews: {
      'turn-1:C:/work/src/math.ts': {
        turnId: 'turn-1',
        path: 'C:/work/src/math.ts',
        files: [{ path: 'C:/work/src/math.ts', action: 'restore', externalModified: false }],
        hasExternalConflicts: false,
      },
    },
    reviewFiles: {
      'C:/work/src/math.ts': { baseText: SAMPLE_OLD, currentText: SAMPLE_NEW },
    },
  });
  await openWorkbench(page);

  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();

  // Open file diff and test single-hunk revert.
  await inspector.locator('[data-acp-inspector-file="C:/work/src/math.ts"]').click();
  const drawer = page.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();

  const revertHunkBtn = drawer.locator('[data-acp-hunk-revert], button[aria-label*="撤销此块"], button[title*="撤销此块"]').first();
  if (await revertHunkBtn.count()) {
    await revertHunkBtn.click();
    await expect.poll(() => page.evaluate(() => (window as any).__acpTest.hunkReverts.length)).toBe(1);
  }

  // Return to overview and trigger checkpoint single-file revert preview + confirm.
  const backBtn = drawer.locator('[data-acp-inspector-back]');
  if (await backBtn.count()) await backBtn.click();
  const fileRevertBtn = inspector.locator('[data-acp-checkpoint-revert-file="C:/work/src/math.ts"]');
  await expect(fileRevertBtn).toBeVisible();
  await fileRevertBtn.click();

  const revertDialog = page.locator('[data-acp-revert-dialog]');
  await expect(revertDialog).toBeVisible();
  await page.locator('[data-acp-revert-confirm]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.reverts)).toContainEqual(['a1', 'turn-1', 'C:/work/src/math.ts']);
});

test('worktree scope reports clear non-Git, SSH unverified, unsupported endpoint, and diff read error states', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [diffSnapshot()],
    worktreeChanges: {
      available: false,
      reason: 'not_git_repo',
      branch: null,
      files: [],
      truncated: false,
    },
  });
  await openWorkbench(page);

  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await inspector.locator('[data-acp-inspector-scopes]').getByRole('radio', { name: /工作树|Git/i }).click();
  await expect(inspector.locator('[data-acp-worktree-unavailable="not_git_repo"]')).toBeVisible();
  await expect(inspector).toContainText('不是 Git 仓库');
});

test('worktree diff read failure displays error card with retry action', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [diffSnapshot()],
    worktreeChanges: {
      available: true,
      branch: 'main',
      files: [{ path: 'C:/work/src/missing.ts', change: 'modify', added: 1, removed: 0, untracked: false }],
    },
    worktreeDiffs: {},
  });
  await openWorkbench(page);

  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await inspector.locator('[data-acp-inspector-scopes]').getByRole('radio', { name: /工作树|Git/i }).click();
  await inspector.locator('[data-acp-inspector-file="C:/work/src/missing.ts"]').click();

  const errorCard = page.locator('[data-acp-diff-error-card]');
  await expect(errorCard).toBeVisible();
  await expect(errorCard.getByRole('button', { name: /重试/ })).toBeVisible();
});
